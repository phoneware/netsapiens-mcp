import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { enumerateToolCatalog, getToolCatalogView } from '../access/groups.js';
import { toolRegistry } from '../generated/registry.js';
import { v1ToolRegistry } from '../generated/v1/registry.js';
import { CURATED_CATALOG } from '../tools/curated/catalog.js';
import { buildMetaTools } from '../tools/curated/meta.js';
import { cleanCatalogText } from '../../scripts/catalog-text.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const catalogPath = resolve(root, 'build/catalog/tool-catalog.json');
const json = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
interface CatalogTool { name: string; exposed?: string; groups: string[]; section: string; title: string; does: string; since: string }
interface Catalog {
 version: string;
 mode: string;
 sections: Array<{ id: string }>;
 tools: CatalogTool[];
 shadowed: string[];
 notRunnable: Array<{ name: string; reason: string }>;
 retired: Array<{ name: string; removedIn: string }>;
}
const sorted = (names: Iterable<string>): string[] => [...names].sort();

/** Throws with the affected tool name when the published policy groups differ from dispatch. */
function assertParity(catalog: Catalog): void {
 const runtime = enumerateToolCatalog();
 expect(sorted(catalog.tools.map((tool) => tool.name))).toEqual(sorted(runtime.map((tool) => tool.canonical)));
 const view = getToolCatalogView();
 for (const tool of catalog.tools) {
  const entry = view.lookupTool(tool.name);
  expect(entry, tool.name).toBeDefined();
  expect(tool.groups, tool.name).toEqual(entry!.groups);
  if (tool.exposed) expect(view.lookupTool(tool.exposed)?.canonical, tool.name).toBe(tool.name);
 }
}

function generator(input: string) {
 return spawnSync(process.execPath, ['--import', 'tsx', 'scripts/generate-catalog.ts', input], {
  cwd: root, encoding: 'utf8', env: { ...process.env, MCP_TOOL_MODE: 'curated' },
 });
}

describe('published tool catalog', () => {
 // Curated mode is explicit so overlapping registry names select the same definition as dispatch.
 process.env.MCP_TOOL_MODE = 'curated';
 const bytes = readFileSync(catalogPath);
 const catalog = JSON.parse(bytes.toString('utf8')) as Catalog;

 it('decodes documentation entities only once', () => {
  expect(cleanCatalogText('&amp;quot; &quot; &amp;')).toBe('&quot; " &');
 });

 it('matches all runnable dispatch names and their policy groups', () => {
  expect(catalog.mode).toBe('curated');
  assertParity(catalog);
  const direct = new Set([
   ...CURATED_CATALOG.map((tool) => tool.schema.name),
   ...buildMetaTools(new Map(), async () => undefined).map((tool) => tool.schema.name),
  ]);
  const generated = new Map(toolRegistry);
  for (const [name, def] of v1ToolRegistry) if (!generated.has(name)) generated.set(name, def);
  const reachable = new Set(direct);
  for (const [name, def] of generated) if (!direct.has(name) && !def.operation?.multipartOnly) reachable.add(name);
  expect(sorted(catalog.tools.map((tool) => tool.name))).toEqual(sorted(reachable));
 });

 it('detects a missing transcript classification', () => {
  const entry = catalog.tools.find((tool) => tool.groups.includes('@content:transcript'));
  expect(entry).toBeDefined();
  const changed = { ...catalog, tools: catalog.tools.map((tool) => tool === entry
   ? { ...tool, groups: tool.groups.filter((group) => group !== '@content:transcript') } : tool) };
  expect(() => assertParity(changed)).toThrow();
 });

 it('pins every name present in the v3.4.0 registries, including unavailable uploads', () => {
  const baseline = json<string[]>(resolve(root, 'catalog/v3.4.0-names.json'));
  const current = new Set([...toolRegistry.keys(), ...v1ToolRegistry.keys(),
   ...CURATED_CATALOG.map((tool) => tool.schema.name),
   ...buildMetaTools(new Map(), async () => undefined).map((tool) => tool.schema.name)]);
  const lock = json<{ names: Record<string, { since: string }>; retired: Record<string, { removedIn: string }> }>(resolve(root, 'catalog/names.lock.json'));
  if (catalog.version === '3.5.0') {
   expect(sorted(current)).toEqual(baseline);
   expect(sorted(Object.keys(lock.names))).toEqual(baseline);
  }
  expect(sorted(Object.keys(lock.names))).toEqual(sorted(current));
  expect(catalog.tools.every((tool) => tool.since === lock.names[tool.name].since)).toBe(true);
  expect(catalog.retired).toEqual(Object.entries(lock.retired).map(([name, { removedIn }]) => ({ name, removedIn })).sort((a, b) => a.name.localeCompare(b.name)));
 });

 it('names every multipart tool dispatch refuses and no others', () => {
  const view = getToolCatalogView();
  const blocked = [...toolRegistry.entries(), ...v1ToolRegistry.entries()]
   .filter(([name, def]) => def.operation?.multipartOnly && view.lookupTool(name)?.canonical === name && view.lookupTool(name)?.groups.includes('@generated'))
   .map(([name]) => name);
  expect(sorted(catalog.notRunnable.map((entry) => entry.name))).toEqual(sorted(blocked));
  expect(catalog.notRunnable.every((entry) => entry.reason === 'Multipart upload is not supported')).toBe(true);
  expect(catalog.tools.some((tool) => blocked.includes(tool.name))).toBe(false);
 });

 it('has a reviewed section and a short description for every entry', () => {
  const sections = new Set(catalog.sections.map((section) => section.id));
  for (const tool of catalog.tools) {
   expect(sections.has(tool.section), tool.name).toBe(true);
   expect(tool.title.length, tool.name).toBeGreaterThan(0);
   expect(tool.does.length, tool.name).toBeGreaterThan(0);
   expect(tool.does.length, tool.name).toBeLessThanOrEqual(200);
   expect(tool.title + tool.does, tool.name).not.toMatch(/[\u2013\u2014]/);
  }
 });

 it('fails generation when a tool has no section', () => {
  const sections = json<{ sections: Array<{ curated: string[] }> }>(resolve(root, 'catalog/sections.json'));
  for (const section of sections.sections) section.curated = section.curated.filter((name) => name !== 'find_user');
  const dir = mkdtempSync(join(tmpdir(), 'tool-catalog-test-'));
  try {
   const path = join(dir, 'sections.json');
   writeFileSync(path, JSON.stringify(sections));
   const result = generator(path);
   expect(result.status).not.toBe(0);
   expect(result.stderr).toContain('No section for tool find_user');
  } finally { rmSync(dir, { recursive: true, force: true }); }
 });

 it('ships a digest for the exact catalog bytes', () => {
  const digest = createHash('sha256').update(bytes).digest('hex');
  expect(readFileSync(`${catalogPath}.sha256`, 'utf8')).toBe(`${digest}  tool-catalog.json\n`);
 });
});
