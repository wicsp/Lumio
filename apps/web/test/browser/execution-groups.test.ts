import { describe, expect, test } from "bun:test";
import { Job, WorkAttention, WorkTask } from "@lumio/schema";
import { executionGroups, runningTopicTasks, topicTaskGroups } from "../../src/client/execution-groups.ts";

const at = "2026-11-05T00:00:00Z";
const id = (prefix: string, n: number) => `${prefix}_${String(n).padStart(26, "0")}`;
function run(n: number, status: Job["status"], task?: number, round = 1): Job {
  return Job.parse({ spec: {
    protocol_version: 2, id: id("job", n), runtime: id("act", 1), lease: "synthetic-lease-value",
    run: { kind: "agent", engine: "codex", prompt: "Synthetic test" }, workdir: "~/synthetic", timeout_seconds: 60,
    created: at, ...(task === undefined ? {} : { source: { task: id("task", task), round } }),
  }, status });
}
function task(n: number, turn: WorkTask["turn"], outcome: WorkTask["outcome"] = "open"): WorkTask {
  return WorkTask.parse({ schema_version: 3, type: "task", created_by: "act_00000000000000000000000001", updated_by: "act_00000000000000000000000001", id: id("task", n), title: "Synthetic task", description: "",
    revision: 1, outcome, turn, created: at, updated: at, tags: [], dependencies: [], references: [] });
}
function attention(job: Job, kind: WorkAttention["kind"] = "review"): WorkAttention {
  return WorkAttention.parse({ task: job.spec.source!.task, title: "Synthetic task", kind, job: job.spec.id,
    round: job.spec.source!.round, since: at });
}
const human = (reason: "answer" | "review" | "failed" | "todo", job: Job): WorkTask["turn"] =>
  ({ holder: "human", reason, since: at, job: job.spec.id, round: job.spec.source!.round });

describe("execution attention follows the current turn", () => {
  test("the four handled historical questions leave attention without deleting their results", () => {
    const old = [1, 2, 3, 4].map(n => run(n, "waiting_for_human", n));
    const newer = [1, 2, 3, 4].map(n => run(n + 4, "done", n, 2));
    const tasks = newer.map((job, i) => task(i + 1, { holder: "nobody", reason: "on_hold", since: at }, "done"));
    const jobs = [...old, ...newer];
    const before = JSON.stringify(jobs);
    expect(executionGroups(jobs, tasks, [])).toEqual({ needs: [], live: [], history: jobs });
    expect(JSON.stringify(jobs)).toBe(before);
  });

  test("a current review or checkpoint needs attention even though the run is done", () => {
    const old = run(1, "waiting_for_human", 1), current = run(2, "done", 1, 3);
    const checkpoint = WorkAttention.parse({ ...attention(current), stage: "tag-ok", prompt: "Tag it?" });
    const groups = executionGroups([current, old], [task(1, { ...human("review", current), stage: checkpoint.stage })], [checkpoint]);
    expect(groups.needs).toEqual([current]);
    expect(groups.history).toEqual([old]);
  });

  test("an empty attention response is authoritative rather than enabling the legacy fallback", () => {
    const waiting = run(1, "waiting_for_human", 1);
    expect(executionGroups([waiting], [task(1, human("answer", waiting))], []).needs).toEqual([]);
    expect(executionGroups([waiting], undefined, []).history).toEqual([waiting]);
  });

  test("answering or taking the task back removes attention without another run", () => {
    const job = run(1, "waiting_for_human", 1);
    expect(executionGroups([job], [task(1, human("answer", job))]).needs).toEqual([job]);
    const groups = executionGroups([job], [task(1, { holder: "human", reason: "todo", since: at })]);
    expect(groups.needs).toEqual([]);
    expect(groups.history).toEqual([job]);
  });

  test("old Hubs use task turns for current questions, failures and reviews", () => {
    for (const [status, reason] of [["waiting_for_human", "answer"], ["failed", "failed"], ["unknown", "failed"], ["done", "review"]] as const) {
      const job = run(1, status, 1);
      expect(executionGroups([job], [task(1, human(reason, job))]).needs).toEqual([job]);
    }
  });

  test("completed, cancelled, delegated, external and held tasks don't resurrect old problems", () => {
    const jobs = [run(1, "waiting_for_human", 1), run(2, "failed", 1), run(3, "unknown", 1)];
    const turns: WorkTask[] = [
      task(1, { holder: "nobody", reason: "on_hold", since: at }, "done"),
      task(1, { holder: "nobody", reason: "on_hold", since: at }, "cancelled"),
      task(1, { holder: "codex@mac", reason: "working", since: at, job: id("job", 4), round: 4 }),
      task(1, { holder: "external", reason: "waiting", since: at, note: "CI" }),
      task(1, { holder: "nobody", reason: "on_hold", since: at }),
    ];
    for (const current of turns) expect(executionGroups(jobs, [current])).toEqual({ needs: [], live: [], history: jobs });
  });

  test("stale attention stays in run history after a task is held, blocked or deleted", () => {
    const job = run(1, "waiting_for_human", 1);
    const current = task(1, human("answer", job));
    const decision = attention(job, "question");
    expect(executionGroups([job], [current], [decision]).needs).toEqual([job]);
    for (const tasks of [
      [task(1, { holder: "nobody", reason: "on_hold", since: at })],
      [{ ...current, blocked_by: [id("task", 2)] }],
      [],
    ]) {
      expect(executionGroups([job], tasks, [decision]).history).toEqual([job]);
      expect(executionGroups([job], tasks).history).toEqual([job]);
    }
  });

  test("matching the current job also checks the task id", () => {
    const job = run(1, "done", 1);
    expect(executionGroups([job], undefined, [{ ...attention(job), task: id("task", 2) }]).needs).toEqual([]);
  });

  test("legacy fallback ignores superseded rounds even with a status filter and tied timestamps", () => {
    const old = run(1, "waiting_for_human", 1), current = run(2, "done", 1, 2);
    for (const jobs of [[current, old], [old, current]]) {
      expect(executionGroups(jobs, undefined, undefined, "waiting_for_human")).toEqual({ needs: [], live: [], history: [old] });
    }
    expect(executionGroups([old]).needs).toEqual([old]);
  });

  test("status filtering preserves the classification of a current review", () => {
    const old = run(1, "failed", 1), current = run(2, "done", 1, 2);
    expect(executionGroups([old, current], undefined, [attention(current)], "failed")).toEqual({ needs: [], live: [], history: [old] });
    expect(executionGroups([old, current], undefined, [attention(current)], "done").needs).toEqual([current]);
  });

  test("physical live runs stay live and each run appears once", () => {
    const live = ["queued", "assigned", "running"].map((status, i) => run(i + 1, status as Job["status"], 1, i + 1));
    const done = run(4, "done", 2), cancelled = run(5, "cancelled", 2, 2);
    const groups = executionGroups([...live, done, cancelled], [], []);
    expect(groups).toEqual({ needs: [], live, history: [done, cancelled] });
    expect(new Set(Object.values(groups).flat()).size).toBe(5);
  });

  test("standalone and routine problem runs remain visible without a Work turn", () => {
    const standalone = run(1, "failed");
    const routine = Job.parse({ ...run(2, "unknown"), spec: { ...run(2, "unknown").spec,
      source: { routine: id("rtn", 1), round: 1 } } });
    expect(executionGroups([standalone, routine], [], []).needs).toEqual([standalone, routine]);
  });

  test("standalone command failures stay in history and active commands stay in progress", () => {
    const command = (n: number, status: Job["status"]) => {
      const job = run(n, status);
      return Job.parse({ ...job, spec: { ...job.spec, run: { kind: "command", argv: ["/demo/script"] } } });
    };
    const failed = command(1, "failed"), unknown = command(2, "unknown"), running = command(3, "running");
    const routine = Job.parse({ ...failed, spec: { ...failed.spec, id: id("job", 4), source: { routine: id("rtn", 1), round: 1 } } });
    const jobs = [failed, unknown, running, routine];
    expect(executionGroups(jobs, [], [])).toEqual({ needs: [routine], live: [running], history: [failed, unknown] });
    expect(executionGroups(jobs, [], [], "failed")).toEqual({ needs: [routine], live: [], history: [failed] });
  });
});

describe("topic card shows only current running branches", () => {
  const worker = { holder: "codex@test", reason: "working", since: at, job: id("job", 1), round: 1 } as const;
  const linked = { task: id("task", 1), reason: "watch" as const, runs: [{ id: worker.job, status: "running" }] };
  const visible = (current: WorkTask, jobs: Job[]) =>
    runningTopicTasks([linked], new Map([[current.id, current]]), jobs);

  test("a watched task leaves the card once execution stops, even when its cached signal is stale", () => {
    const current = task(1, worker);
    for (const status of ["queued", "assigned", "done", "failed", "cancelled", "unknown", "waiting_for_human"] as const)
      expect(visible(current, [run(1, status, 1)])).toEqual([]);
    const active = run(1, "running", 1);
    for (const turn of [
      { holder: "nobody", reason: "idle", since: at, job: worker.job, round: 1 },
      { holder: "external", reason: "waiting", since: at },
      { holder: "nobody", reason: "on_hold", since: at },
      human("review", active), human("todo", active), human("answer", active), human("failed", active),
    ] as const) expect(visible(task(1, turn), [active])).toEqual([]);
    for (const outcome of ["done", "cancelled"] as const)
      expect(visible(task(1, { holder: "nobody", reason: "on_hold", since: at }, outcome), [active])).toEqual([]);
  });

  test("a follow-up uses the current job, never the old round or another task", () => {
    const current = task(1, { ...worker, job: id("job", 3), round: 3 });
    const old = run(1, "running", 1);
    expect(visible(current, [old, run(3, "running", 2)])).toEqual([]);
    const resumed = run(3, "running", 1, 3);
    expect(visible(current, [old, resumed])[0]?.runs).toEqual([{ job: resumed, agent: worker.holder, round: 3 }]);
    expect(visible(task(2, worker), [run(1, "running", 2)])).toEqual([]);
  });

  test("parallel branches share one row and completed branches disappear independently", () => {
    const current = task(1, { holder: "agents", reason: "working", since: at, parallel: [
      { stage: "draft", agent: "codex@test", job: worker.job, round: 1 },
      { stage: "verify", agent: "pi@test", job: id("job", 2), round: 2 },
    ] });
    const second = run(2, "running", 1, 2);
    expect(visible(current, [run(1, "running", 1), second]).map(row => row.runs.length)).toEqual([2]);
    expect(visible(current, [run(1, "done", 1), second])[0]?.runs).toEqual([{ job: second, agent: "pi@test", round: 2 }]);
  });
});

describe("topic status follows ownership and current execution", () => {
  const topic = { id:id("desk",1), home:id("idea",1), title:"A", scope:"", watching:[], excluded:[] };
  const source = {module:"knowledge" as const,id:topic.home};
  const worker = {holder:"codex@test",reason:"working",since:at,job:id("job",1),round:1} as const;
  const current = {...task(1,worker),topic_ids:[topic.id,id("desk",2)],references:[source]};
  const live = run(1,"running",1);
  const rows = (list: WorkTask[]) => new Map(list.map(t => [t.id,t]));
  test("one row per owner without a brief, independent of duplicated watch evidence or old rounds", () => {
    const watch = {...topic,watching:[current.id]};
    const signal = {task:current.id, reason:"watch" as const, runs:[]};
    const tasks = rows([current]);
    expect(topicTaskGroups(watch,tasks,[live,live],[signal,signal]).running).toHaveLength(1);
    expect(topicTaskGroups({...topic,id:id("desk",2)},tasks,[live]).running).toHaveLength(1);
    expect(topicTaskGroups({...topic,id:id("desk",3)},tasks,[live],[signal]).running).toEqual([]);
    expect(topicTaskGroups({...watch,excluded:[current.id]},tasks,[live]).running).toEqual([]);
    expect(topicTaskGroups(topic,tasks,[run(1,"running",1,2)]).running).toEqual([]);
    for (const status of ["queued","assigned"] as const) {
      const groups = topicTaskGroups(topic,tasks,[run(1,status,1)]);
      expect(groups.running).toEqual([]);
      expect(groups.queued).toEqual([current]);
    }
  });
  test("old direct home links are compatible, explicit removal and material-only references stay out", () => {
    const old = {...task(2,human("todo",live)),references:[source]};
    const other = {...task(3,human("todo",live)),references:[source],topic_ids:[]};
    expect(topicTaskGroups(topic,rows([old,other]),[]).other).toEqual([old]);
    expect(topicTaskGroups(topic,rows([{...old,topic_ids:[]}]),[]).other).toEqual([]);
  });
  const owned = (task: WorkTask) => ({ ...task, topic_ids: [topic.id] });
  test("three open deliveries (rounds 1, 1, 2) stay in history even with stale questions and running signals", () => {
    const results = [run(1, "done", 1), run(2, "done", 2), run(3, "done", 3, 2)];
    const delivered = results.map((job, i) => owned(task(i + 1, {
      holder: "nobody", reason: "idle", since: at, job: job.spec.id, round: job.spec.source!.round,
    })));
    const old = run(4, "waiting_for_human", 3);
    const before = structuredClone(delivered);
    const stale = { task: delivered[2]!.id, reason: "owner" as const, runs: [{ id: old.spec.id, status: old.status }] };
    for (const jobs of [[], [...results, old, run(5, "running", 3)]]) {
      expect(topicTaskGroups(topic, rows(delivered), jobs, [stale])).toEqual({
        running: [], queued: [], needs: [], review: [], other: [], history: before,
      });
    }
    expect(executionGroups([...results, old], delivered, [attention(old, "question")]).needs).toEqual([]);
    expect(delivered).toEqual(before);
  });
  test("only current actionable human turns alert alongside live work and history", () => {
    const review = owned(task(2, { ...human("review", run(2, "done", 2)), stage: "confirm" }));
    const failed = owned(task(3, human("failed", run(3, "failed", 3))));
    const question = owned(task(4, human("answer", run(4, "waiting_for_human", 4))));
    const done = owned(task(5, { holder: "nobody", reason: "on_hold", since: at }, "done"));
    const cancelled = owned(task(6, { holder: "nobody", reason: "on_hold", since: at }, "cancelled"));
    const delivered = owned(task(7, { holder: "nobody", reason: "idle", since: at, job: id("job", 7), round: 1 }));
    const todo = owned(task(8, { holder: "human", reason: "todo", since: at }));
    const blocked = { ...review, id: id("task", 9), blocked_by: [current.id] };
    const list = [current, review, delivered, failed, question, done, cancelled, todo, blocked];
    const { running, ...rest } = topicTaskGroups(topic, rows(list), [live]);
    expect(running.map(row => row.task)).toEqual([current]);
    expect(rest).toEqual({
      queued: [], needs: [failed, question], review: [review], history: [delivered, done, cancelled], other: [todo, blocked],
    });
  });
});
