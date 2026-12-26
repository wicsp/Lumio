import type { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { runWorkspaceScript, workspaceDigest } from "@lumio/platform";
import { AssistantMarkdown, WorkspacePath, type WorkspaceArgs, type WorkspaceProgram, type WorkspaceResult, type WorkspaceSave } from "@lumio/schema";
import { containsSensitiveText } from "./security-review.ts";

type Row = {
  path:string; revision:number; digest:string; summary:string; source:string; created:string;
  state:"enabled"|"disabled"|"cleared"; content:string; samples:string; restored:number|null;
};
type Scope = {
  skillVersions?: ReadonlyMap<string,number>;
  owner:string; source:string; check:()=>Promise<void>;
  compute:(target:string,program:WorkspaceProgram)=>Promise<WorkspaceResult|undefined>;
};
const metadata = "path,revision,digest,summary,source,created,state,restored";
const validOutput = (json:string) => {
  // Keep deeply nested or sensitive device responses out of model context.
  try {
    const output:unknown = JSON.parse(json);
    const encoded = JSON.stringify(output);
    if (!containsSensitiveText(encoded)) return output;
  } catch { /* malformed device result */ }
};

/** The latest immutable row is the head, including after disable/restore.
 * No model-controlled path is ever resolved on a device. */
export class Workspace {
  constructor(private db: Database, private now:()=>Date) {
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_workspace(
      owner TEXT NOT NULL, path TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL,
      summary TEXT NOT NULL, content TEXT NOT NULL, samples TEXT NOT NULL,
      source TEXT NOT NULL, created TEXT NOT NULL, state TEXT NOT NULL, restored INTEGER,
      PRIMARY KEY(owner,path,revision))`);
  }

  private get(owner:string,path:string,version?:number) {
    return this.db.query<Row,[string,string,number|null]>(
      "SELECT "+metadata+",content,samples FROM assistant_workspace WHERE owner=? AND path=? AND (?3 IS NULL OR revision=?3) ORDER BY revision DESC LIMIT 1"
    ).get(owner,path,version??null);
  }

  async apply(scope:Scope, args:WorkspaceArgs):Promise<unknown> {
    await scope.check();
    const {owner,source} = scope;
    if (containsSensitiveText(JSON.stringify(args))) return {error:"sensitive_input"};
    if (args.op === "list") {
      const offset = args.offset??0;
      const pinned=scope.skillVersions ? JSON.stringify(Object.fromEntries(scope.skillVersions)) : null;
      const rows = this.db.query(`SELECT ${metadata} FROM assistant_workspace w
        WHERE owner=? AND revision=CASE WHEN ?2 IS NOT NULL AND path GLOB 'skills/*'
          THEN (SELECT value FROM json_each(?2) WHERE key=w.path)
          ELSE (SELECT max(revision) FROM assistant_workspace WHERE owner=w.owner AND path=w.path) END
        AND (path GLOB 'skills/*' OR path GLOB 'scripts/*' OR path GLOB 'scratch/*')
        AND state!='cleared' AND (state='enabled' OR ?) AND instr(path,?)=1
        AND instr(lower(path || ' ' || summary),lower(?))>0 ORDER BY path LIMIT 21 OFFSET ?`)
        .all(owner,pinned,Number(!!args.include_disabled),args.prefix??"",args.query??"",offset);
      return {files:rows.slice(0,20),...(rows.length>20 && {next_offset:offset+20})};
    }
    const path = args.path;
    if (!WorkspacePath.safeParse(path).success) return {error:"not_found"};
    const skill = path.startsWith("skills/");
    if (skill && !["read","history"].includes(args.op)) return {error:"human_configuration_required"};
    const pinned = skill && scope.skillVersions ? scope.skillVersions.get(path)??0 : undefined;
    const head = this.get(owner,path,pinned);
    const current = head?.state === "cleared" ? null : head;
    const stale = {error:"revision_conflict", current_revision:current?.revision??null, hint:"Read the current path first."};
    if (args.op === "history") {
      const versions = this.db.query(`SELECT ${metadata} FROM assistant_workspace
        WHERE owner=? AND path=? AND state!='cleared' AND revision<? ORDER BY revision DESC LIMIT 20`)
        .all(owner,path,Math.min(args.before??Number.MAX_SAFE_INTEGER,(pinned??Number.MAX_SAFE_INTEGER)+1));
      return {versions};
    }
    if (args.op === "read") {
      if (!args.version && current?.state==="disabled") return {error:"disabled",revision:current.revision};
      if (args.version && pinned!==undefined && args.version>pinned) return {error:"not_found"};
      const row = args.version ? this.get(owner,path,args.version) : current;
      if (!row || row.state === "cleared") return {error:"not_found"};
      if (skill && (workspaceDigest(row.content)!==row.digest || !AssistantMarkdown.safeParse(row.content).success ||
          containsSensitiveText(row.content))) return {error:"invalid_skill"};
      const {content, samples, ...info} = row;
      return { ...info, content, samples:JSON.parse(samples), untrusted:true };
    }
    if (args.revision !== current?.revision) return stale;
    if (args.op==="save" && current?.state==="disabled") return {error:"disabled",hint:"Restore a version first."};
    if (args.op === "run") {
      if (!current || current.state!=="enabled") return {error:"disabled"};
      const {digest,content,revision} = current;
      const program = {content,digest,input:args.input};
      if (workspaceDigest(content)!==digest) return {error:"digest_mismatch"};
      const result = args.runtime ? await scope.compute(args.runtime,program) : await runWorkspaceScript(program);
      await scope.check();
      const info = {path,revision,digest,executor:args.runtime??"hub"};
      if (!result) return {...info,error:"runtime_unavailable"};
      if (result.digest!==digest) return {...info,error:"digest_mismatch"};
      if (!result.ok) return {...info,error:result.error};
      const output = validOutput(result.json);
      return output===undefined ? {...info,error:"invalid_result"} : {...info,output,untrusted:true};
    }
    const restored = args.op==="restore" ? args.version : null;
    const base = restored ? this.get(owner,path,restored) : current;
    if (args.op!=="save" && (!base || base.state==="cleared")) return {error:"not_found"};
    if (args.op==="disable" && current?.state==="disabled") return {error:"already_disabled"};
    const state = args.op==="disable" ? "disabled" : args.op==="clear" ? "cleared" : "enabled";
    const content = state==="cleared" ? "" : args.op==="save" ? args.content : base!.content;
    const summary = state==="cleared" ? "" : args.op==="save" ? args.summary : base!.summary;
    const digest = workspaceDigest(content);
    if (args.op==="restore" && base?.digest!==digest) return {error:"digest_mismatch"};
    const samples: NonNullable<WorkspaceSave["samples"]> = state==="cleared" ? [] :
      args.op==="save" ? args.samples??[] : JSON.parse(base!.samples);
    const encoded = JSON.stringify(samples);
    if (encoded.length > 16000) return {error:"samples_too_large"};
    if (state==="enabled") {
      for (const [index,sample] of samples.entries()) {
        const result = await runWorkspaceScript({content,digest,input:sample.input});
        if (!result.ok) return {error:result.error,sample:index,published:false};
        const output = validOutput(result.json);
        if (output===undefined || !isDeepStrictEqual(output,sample.expected))
          return {error:"sample_failed",sample:index,actual:output,published:false};
      }
    }
    await scope.check();
    return this.db.transaction(() => {
      if (this.get(owner,path)?.revision !== head?.revision) return stale;
      const revision = (head?.revision??0)+1;
      const created = this.now().toISOString();
      if (state==="cleared") this.db.query("DELETE FROM assistant_workspace WHERE owner=? AND path=?").run(owner,path);
      this.db.query(`INSERT INTO assistant_workspace
        (owner,path,revision,digest,summary,content,samples,source,created,state,restored)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(owner,path,revision,digest,summary,content,encoded,source,created,state,restored);
      return {path,revision,digest,summary,state,source,created,restored,verified:state==="enabled"?samples.length:0};
    }).immediate();
  }
}
