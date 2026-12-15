import { expect, test } from "bun:test";
import { compactToolSchema, compactToolSpec, prepareDisclosedTools, type DisclosableTool } from "../src/tool-disclosure.ts";

function fakeTool(name: string, effect: "read" | "write" = "read"): DisclosableTool {
  return {
    spec: {
      name,
      description: `Tool ${name}`,
      input_schema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", pattern: "^[a-z]+_[0-9A-HJKMNP-TV-Z]{26}$", minLength: 10, maxLength: 64 },
        },
      },
    },
    effect,
    async execute(args) {
      return { invoked: name, args };
    },
  };
}

test("compactToolSchema strips non-semantic JSON Schema boilerplate without dropping properties", () => {
  const compacted = compactToolSchema({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    additionalProperties: false,
    properties: {
      id: { type: "string", pattern: "^pap_[0-9A-Z]{26}$", minLength: 10, maxLength: 50 },
    },
    required: ["id"],
  }) as Record<string, unknown>;

  expect(compacted.$schema).toBeUndefined();
  expect(compacted.additionalProperties).toBe(false);
  expect(compacted.required).toEqual(["id"]);
  const props = compacted.properties as Record<string, Record<string, unknown>>;
  expect(props.id?.type).toBe("string");
  expect(props.id).toEqual({ type: "string", pattern: "^pap_[0-9A-Z]{26}$", minLength: 10, maxLength: 50 });
  const schema = { properties: { format: { type: "string", description: "x".repeat(150) }, pattern: { type: "string" } } };
  expect(compactToolSchema(schema)).toEqual(schema);
});

test("prepareDisclosedTools keeps core tools fixed and exposes deferred tools via tools__list and tools__invoke", async () => {
  const all: DisclosableTool[] = [
    fakeTool("knowledge__note__search"),
    fakeTool("knowledge__note__show"),
    fakeTool("knowledge__note__links"),
    fakeTool("knowledge__ainote__create", "write"),
    fakeTool("knowledge__ainote__update", "write"),
    fakeTool("work__project__list"),
    fakeTool("work__project__show"),
    fakeTool("work__task__list"),
    fakeTool("work__task__show"),
    fakeTool("work__task__create", "write"),
    fakeTool("work__task__update", "write"),
    fakeTool("work__task__comment", "write"),
    fakeTool("work__task__dispatch", "write"),
    fakeTool("ui__desk_place"),
    fakeTool("ui__desk_annotate"),
    fakeTool("ui__navigate"),
    // Low-frequency tools that should be deferred behind tools__list / tools__invoke
    fakeTool("work__project__create", "write"),
    fakeTool("execution__job__list"),
    fakeTool("personal__event__list"),
  ];

  const { exposedSpecs, execTools, deferredDomains } = prepareDisclosedTools(all);
  expect(exposedSpecs.map(s => s.name)).toContain("tools__list");
  expect(exposedSpecs.map(s => s.name)).toContain("tools__invoke");
  expect(exposedSpecs.map(s => s.name)).not.toContain("work__project__create");
  expect(deferredDomains).toEqual(["work_admin", "execution", "personal"]);

  const listTool = execTools.find(t => t.spec.name === "tools__list")!;
  const listed = (await listTool.execute({ domain: "work_admin" }, undefined as never)) as { tools: Array<{ name: string }> };
  expect(listed.tools.map(t => t.name)).toEqual(["work__project__create"]);

  const invokeTool = execTools.find(t => t.spec.name === "tools__invoke")!;
  const result = await invokeTool.execute({ name: "work__project__create", args: { id: "proj_1" } }, undefined as never);
  expect(result).toEqual({ invoked: "work__project__create", args: { id: "proj_1" } });
});

test("small windows retain a tool index and can retrieve a single complete constrained schema", async () => {
  const raw = [fakeTool("history__recall"), fakeTool("work__task__update", "write"), fakeTool("knowledge__note__show")];
  const { exposedSpecs, execTools } = prepareDisclosedTools(raw, true);
  expect(exposedSpecs.map(s => s.name)).toEqual(["history__recall", "tools__list", "tools__invoke"]);
  const list = execTools.find(t => t.spec.name === "tools__list")!;
  expect(JSON.stringify(await list.execute({}, undefined as never))).not.toContain("input_schema");
  const result = await list.execute({ name: "work__task__update" }, undefined as never) as { tools: DisclosableTool["spec"][] };
  expect(result.tools).toHaveLength(1);
  expect(result.tools[0]?.input_schema).toEqual(compactToolSpec(raw[1]!.spec).input_schema);
});
