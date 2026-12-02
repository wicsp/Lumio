import { useEffect, useMemo, useState } from "react";
import type { KnowledgeGraphArgs, WorkTask } from "@lumio/schema";
import { knowledgeGraphData, MAX_TASK_NODES, noteGraph, taskGraph } from "../graph/data.ts";
import { forceLayoutAsync, layeredLayout, type Edge, type Point } from "../graph/layout.ts";
import { t } from "../i18n.ts";
import { turnGroup } from "../turn.ts";
import { useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { Button, Empty, Field, Group, Read } from "./ui.tsx";

interface GraphNode { id: string; label: string; center?: boolean; external?: boolean; ready?: boolean }

export function NotesGraph({ filter, reference }: { filter: KnowledgeGraphArgs; reference?: string }) {
  const { session, active, navigate } = useWorkspace();
  const [hideIsolated, setHideIsolated] = useState(false);
  const [depth, setDepth] = useState<1 | 2>(1);
  const key = JSON.stringify([reference, filter, depth]);
  const graph = useResource(key, 0, async () => reference
    ? noteGraph(reference, depth, ref => session.client.links(ref, { includePrivate: filter.include_private }))
    : session.client.knowledgeGraph(filter), active);
  const edges = useMemo(() => graph.data && ("truncated" in graph.data ? graph.data : knowledgeGraphData(graph.data, hideIsolated)), [graph.data, hideIsolated]);

  return <Group title={t(reference ? "Related notes" : "Knowledge graph")}>
    {reference ? <Field label={t("Depth")}><select value={depth} onChange={event => setDepth(event.target.value === "2" ? 2 : 1)}>
      <option value="1">{t("Direct links")}</option><option value="2">{t("Two levels")}</option>
    </select></Field> : <label className="rx-check"><input type="checkbox" checked={hideIsolated} onChange={event => setHideIsolated(event.target.checked)} />{t("Hide isolated notes")}</label>}
    <Read resource={graph}>{() => edges && <>
      {edges.truncated && <p className="rx-note">{t("Showing {0} notes", edges.nodes.length)}</p>}
      <Network nodes={edges.nodes} edges={edges.edges} active={active} open={id => navigate("knowledge", id)} />
    </>}</Read>
  </Group>;
}

export function ProjectGraph({ tasks }: { tasks: WorkTask[] }) {
  const { session, active, revision, navigate } = useWorkspace();
  const all = useResource("all-tasks", revision, () => session.client.workTasks(), active);
  const { nodes, edges } = useMemo(() => taskGraph(tasks, all.data ?? [], task => ({ state: turnGroup(task) })), [tasks, all.data]);
  const graph = useMemo(() => layeredLayout(nodes.map(item => item.id), edges), [nodes, edges]);
  return <Group title={t("Dependency graph")}>
    {nodes.length > MAX_TASK_NODES ? <Empty>{t("Too many tasks to show the dependency graph.")}</Empty>
      : <div className="rx-graph-scroll"><svg viewBox={"0 0 " + Math.max(720, graph.layers.length * 176) + " " + Math.max(300, ...graph.layers.map(layer => layer.length * 70 + 32))}
        role="group" aria-label={t("Dependency graph")}>
        {edges.map(([a, b]) => {
          const from = graph.position.get(a), to = graph.position.get(b);
          if (!from || !to) return null;
          return <line key={a + ":" + b} x1={from.layer * 176 + 142} y1={from.order * 70 + 43}
            x2={to.layer * 176 + 16} y2={to.order * 70 + 43} stroke="currentColor" opacity=".35" />;
        })}
        {nodes.map(item => {
          const position = graph.position.get(item.id);
          if (!position) return null;
          return <a href={"#work/" + item.id} key={item.id} onClick={event => { event.preventDefault(); navigate("work", item.id); }} aria-label={item.label}>
            <rect x={position.layer * 176 + 16} y={position.order * 70 + 20} width="126" height="46" rx="8"
              fill={item.ready ? "var(--rx-accent-wash)" : "var(--rx-card)"} stroke="currentColor" strokeDasharray={item.external ? "5 4" : undefined} />
            <text x={position.layer * 176 + 24} y={position.order * 70 + 46} fill="currentColor">{shortLabel(item.label, 14)}</text>
          </a>;
        })}
      </svg></div>}
  </Group>;
}

function shortLabel(label: string, max: number) {
  const characters = Array.from(label);
  return characters.length <= max ? label : characters.slice(0, max - 1).join("") + "…";
}

function Network({ nodes, edges, active, open }: { nodes: GraphNode[]; edges: Edge[]; active: boolean; open(id: string): void }) {
  const [positions, setPositions] = useState<{ nodes: GraphNode[]; value: Map<string, Point> }>();
  const [zoom, setZoom] = useState(1);
  useEffect(() => {
    if (!active || !nodes.length) return;
    let current = true;
    const center = nodes.find(node => node.center)?.id;
    void forceLayoutAsync(nodes.map(node => node.id), edges, { height: 500, width: 720, center, iterations: 120, isCurrent: () => current })
      .then(value => { if (value && current) setPositions({ nodes, value }); });
    return () => { current = false; };
  }, [nodes, edges, active]);

  if (!nodes.length) return <Empty>{t("No matching notes.")}</Empty>;
  if (!positions || positions.nodes !== nodes) return <Empty>{t("Loading…")}</Empty>;
  const { value } = positions;
  return <>
    <div className="rx-actions">
      <Button aria-label={t("Zoom out")} disabled={zoom <= 1} onClick={() => setZoom(current => Math.max(1, current - .25))}>−</Button>
      <Button aria-label={t("Zoom in")} disabled={zoom >= 3} onClick={() => setZoom(current => Math.min(3, current + .25))}>+</Button>
    </div>
    <div className="rx-graph-scroll">
      <svg viewBox={"0 0 " + 720 / zoom + " " + 500 / zoom} role="group" aria-label={t("Knowledge graph")}>
        {edges.map(([from, to]) => {
          const left = value.get(from), right = value.get(to);
          return left && right && <line key={from + ":" + to} x1={left.x} y1={left.y} x2={right.x} y2={right.y} stroke="currentColor" opacity=".25" />;
        })}
        {nodes.map(node => {
          const position = value.get(node.id);
          if (!position) return null;
          return <a href={"#knowledge/" + encodeURIComponent(node.id)} key={node.id} aria-label={node.label} onClick={event => {
            event.preventDefault(); open(node.id);
          }}>
            <circle cx={position.x} cy={position.y} r={node.center ? 10 : 6} fill={node.center ? "var(--rx-accent)" : "var(--rx-muted)"} />
            <text x={position.x + 10} y={position.y + 4} fill="currentColor"><title>{node.label}</title>{shortLabel(node.label, 18)}</text>
          </a>;
        })}
      </svg>
    </div>
  </>;
}
