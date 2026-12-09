#!/usr/bin/env tsx

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { enumerateToolCatalog, getToolCatalogView } from '../src/access/groups.js';
import { toolRegistry as v2Registry } from '../src/generated/registry.js';
import { v1ToolRegistry } from '../src/generated/v1/registry.js';
import type { ToolDefinition } from '../src/generated/types.js';
import { v1OperationKeyOf } from '../src/governance/content-operations.js';
import { CURATED_CATALOG } from '../src/tools/curated/catalog.js';
import { buildMetaTools } from '../src/tools/curated/meta.js';
import type { CuratedTool } from '../src/tools/curated/types.js';
import { toolMinRole } from '../src/tools/index.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const json = <T>(path: string): T => JSON.parse(readFileSync(resolve(root, path), 'utf8')) as T;
interface Section { id: string; label: string; says: string; v2: string[]; v1: string[]; curated: string[] }
interface Plain { tools: Record<string, { title: string; does: string }>; v1Objects: Record<string, string> }
interface NameLock { baseline: string; names: Record<string, { since: string }>; retired: Record<string, { removedIn: string }> }

function fileForTag(tag: string): string {
 return tag.toLowerCase().replace(/[\\/\\\\]/g, '-').replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

function clean(text: string): string {
 return text.replace(/\\'/g, "'").replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
  .replace(/[\u2013\u2014]/g, ' ').replace(/[`\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
}

function sentence(text: string, fallback: string): string {
 const first = clean(text).split(/(?<=[.!?])\s/)[0]?.trim() || fallback;
 const safe = first.length <= 200 ? first : fallback;
 if (safe.length > 200) throw new Error(`Description is longer than 200 characters: ${safe}`);
 return /[.!?]$/.test(safe) ? safe : `${safe}.`;
}

function uniqueIndex(sections: Section[], key: 'v1' | 'v2' | 'curated'): Map<string, string> {
 const result = new Map<string, string>();
 for (const section of sections) for (const item of section[key]) {
  if (result.has(item)) throw new Error(`Duplicate ${key} section mapping: ${item}`);
  result.set(item, section.id);
 }
 return result;
}

function main(): void {
 // Dispatch prefers curated names in this mode. Never depend on the caller's environment.
 process.env.MCP_TOOL_MODE = 'curated';
 const version = json<{ version: string }>('package.json').version;
 const { sections } = json<{ sections: Section[] }>(process.argv[2] ?? 'catalog/sections.json');
 const plain = json<Plain>('catalog/plain.json');
 const lock = json<NameLock>('catalog/names.lock.json');
 const v1Sections = uniqueIndex(sections, 'v1');
 const v2Sections = uniqueIndex(sections, 'v2');
 const curatedSections = uniqueIndex(sections, 'curated');
 const sectionByFile = new Map<string, string>();
 for (const [tag, section] of v2Sections) {
  const file = fileForTag(tag);
  if (sectionByFile.has(file)) throw new Error(`Duplicate v2 tag filename: ${file}`);
  sectionByFile.set(file, section);
 }

 // The generated registry imports one file per spec tag. This keeps the tag attached to the exact definition dispatch uses,
 // even when multiple spec operations normalize to the same HTTP key.
 const registrySource = readFileSync(resolve(root, 'src/generated/registry.ts'), 'utf8');
 const identifierSections = new Map<string, string>();
 for (const match of registrySource.matchAll(/import \{ ([^}]+) \} from '\.\/tools\/([^']+)\.js';/g)) {
  const section = sectionByFile.get(match[2]);
  if (!section) throw new Error(`No section for v2 tag file: ${match[2]}`);
  for (const name of match[1].split(',').map((s) => s.trim())) identifierSections.set(name, section);
 }
 const v2ToolSections = new Map<string, string>();
 for (const match of registrySource.matchAll(/toolRegistry\.set\('([^']+)', ([A-Za-z0-9_$]+)\);/g)) {
  const section = identifierSections.get(match[2]);
  if (!section) throw new Error(`No section for v2 tool: ${match[1]}`);
  v2ToolSections.set(match[1], section);
 }

 const curated = new Map<string, CuratedTool>(CURATED_CATALOG.map((tool) => [tool.schema.name, tool]));
 const meta = new Map<string, CuratedTool>(buildMetaTools(new Map(), async () => undefined).map((tool) => [tool.schema.name, tool]));
 const generated = new Map<string, ToolDefinition>(v2Registry);
 for (const [name, def] of v1ToolRegistry) if (!generated.has(name)) generated.set(name, def);
 const allNames = [...new Set([...curated.keys(), ...meta.keys(), ...generated.keys()])].sort();
 const lockedNames = Object.keys(lock.names).sort();
 if (JSON.stringify(allNames) !== JSON.stringify(lockedNames)) {
  const missing = allNames.filter((name) => !Object.hasOwn(lock.names, name));
  const removed = lockedNames.filter((name) => !allNames.includes(name));
  throw new Error(`Catalog names changed. Add new names with their release and move removed names to retired. New: ${missing.join(', ')}; removed: ${removed.join(', ')}`);
 }
 const semver = /^\d+\.\d+\.\d+$/;
 if (!semver.test(lock.baseline)) throw new Error('Invalid catalog baseline');
 for (const [name, entry] of Object.entries(lock.names)) {
  if (!entry || !semver.test(entry.since)) throw new Error(`Missing release for tool ${name}`);
 }
 for (const [name, entry] of Object.entries(lock.retired)) {
  if (lock.names[name]) throw new Error(`Retired name remains active: ${name}`);
  if (!entry || !semver.test(entry.removedIn)) throw new Error(`Missing removal release for tool ${name}`);
 }
 const view = getToolCatalogView();
 const shadowed = [...generated.keys()].filter((name) => !view.lookupTool(name)?.groups.includes('@generated')).sort();
 const notRunnable = [...generated.entries()]
  .filter(([name, def]) => def.operation?.multipartOnly && view.lookupTool(name)?.canonical === name && view.lookupTool(name)?.groups.includes('@generated'))
  .map(([name]) => ({ name, reason: 'Multipart upload is not supported' }))
  .sort((a, b) => a.name.localeCompare(b.name));

 const tools = enumerateToolCatalog().map((entry) => {
  const name = entry.canonical;
  const curatedTool = curated.get(name) ?? meta.get(name);
  const def = curatedTool ?? generated.get(name);
  if (!def) throw new Error(`No definition for ${name}`);
  const origin = entry.groups.includes('@curated') ? 'curated' : entry.groups.includes('@meta') ? 'meta' : 'generated';
  const family = origin !== 'generated' ? origin : def.operation?.family;
  if (!family) throw new Error(`No API family for ${name}`);
  const operations = curatedTool ? [...curatedTool.operations] : def.operation
   ? [family === 'v1' ? v1OperationKeyOf(def.operation.key) : def.operation.key] : [];
  let section: string | undefined;
  let title: string;
  let does: string;
  if (curatedTool) {
   section = curatedSections.get(name);
   const words = plain.tools[name];
   if (!words) throw new Error(`No reviewed description for ${name}`);
   ({ title, does } = words);
  } else if (family === 'v1') {
   const [, object] = operations[0].split(':');
   const label = plain.v1Objects[object];
   section = v1Sections.get(object);
   if (!label) throw new Error(`No reviewed object label for ${object}`);
   title = clean(def.schema.description.replace(/^\[v1\]\s*/, '').split(/\s+[\u2013\u2014]\s+/)[0]);
   does = sentence(`${title} (${label})`, title);
  } else {
   section = v2ToolSections.get(name);
   const [summary, detail] = def.schema.description.split(/\s+[\u2013\u2014]\s+/);
   title = clean(summary.replace(/\s*\[[A-Z]+\s+\/[^\]]*\]\s*$/, ''));
   does = sentence(detail && !/^\[[A-Z]+\s/.test(detail) ? detail : title, title);
  }
  if (!section) throw new Error(`No section for tool ${name}`);
  if (!title || !does || does.length > 200) throw new Error(`Invalid plain description for ${name}`);
  if (/[\u2013\u2014]/.test(title + does)) throw new Error(`Dash in plain description for ${name}`);
  const resolvedExposed = view.lookupTool(entry.exposed);
  return {
   name,
   ...(entry.exposed !== name && resolvedExposed?.canonical === name ? { exposed: entry.exposed } : {}),
   origin,
   family,
   title,
   does,
   class: entry.groups.includes('@destructive') ? 'delete' : entry.groups.includes('@read') ? 'read' : 'change',
   operations,
   contentKinds: entry.groups.filter((group) => group.startsWith('@content:')).map((group) => group.slice('@content:'.length)),
   unclassifiedOutput: entry.groups.includes('@unclassified'),
   section,
   minRole: curatedTool?.minRole ?? toolMinRole(name),
   ...(curatedTool?.targets.selfOnly ? { scope: 'self' } : {}),
   groups: [...entry.groups],
   since: lock.names[name].since,
  };
 }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

 const catalog = {
  schema: 1,
  connector: 'netsapiens-mcp',
  version,
  mode: 'curated',
  baseline: lock.baseline,
  sections: sections.map(({ id, label, says }) => ({ id, label, says })),
  tools,
  shadowed,
  notRunnable,
  retired: Object.entries(lock.retired).map(([name, { removedIn }]) => ({ name, removedIn })).sort((a, b) => a.name.localeCompare(b.name)),
 };
 const bytes = Buffer.from(`${JSON.stringify(catalog)}\n`);
 const sha = createHash('sha256').update(bytes).digest('hex');
 const dir = resolve(root, 'build/catalog');
 mkdirSync(dir, { recursive: true });
 writeFileSync(resolve(dir, 'tool-catalog.json'), bytes);
 writeFileSync(resolve(dir, 'tool-catalog.json.sha256'), `${sha}  tool-catalog.json\n`);
 console.log(`Generated ${tools.length} runnable tools, ${notRunnable.length} unavailable uploads, ${bytes.length} bytes, sha256 ${sha}`);
}

main();
