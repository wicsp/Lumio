import { expect, test } from "bun:test";
import { PersonalPane } from "../../src/client/panes/personal.ts";

test("an unconfigured personal view renders once and recovers after a transient failure", async () => {
  let unavailable = false;
  let renders = 0;
  const state = Object.assign(Object.create(PersonalPane.prototype), {
    disposed: false,
    status: { textContent: "" },
    api: {
      personalView: async () => {
        if (unavailable) throw new Error("fixture connection lost");
        return undefined;
      },
    },
    render() { renders++; },
  }) as { refresh(): Promise<void>; status: { textContent: string } };
  await state.refresh();
  await state.refresh();
  expect(renders).toBe(1);

  unavailable = true;
  await state.refresh();
  expect(state.status.textContent).toBe("Unable to load personal activity.");

  unavailable = false;
  await state.refresh();
  expect(renders).toBe(2);
});

test("a personal write supersedes a view request that started before the write completed", async () => {
  const before = Promise.withResolvers<object>();
  const after = Promise.withResolvers<object>();
  let reads = 0;
  const pane = Object.assign(Object.create(PersonalPane.prototype), {
    api: { personalView: () => ++reads === 1 ? before.promise : after.promise }, todoRequests: new Map(), render() {}, changed() {},
  }) as { refresh(afterWrite?: boolean): Promise<void>; perform(button: object, action: () => Promise<string>): Promise<string>; view?: object };
  const first = pane.refresh();
  const button = { disabled: false, setAttribute() {}, removeAttribute() {} };
  expect(await pane.perform(button, async () => "confirmed")).toBe("confirmed");
  expect(reads).toBe(2);
  const latest = { timezone: "UTC" };
  after.resolve(latest);
  await Bun.sleep(0);
  before.resolve({ timezone: "Asia/Singapore" });
  await first;
  expect(pane.view).toBe(latest);
});
