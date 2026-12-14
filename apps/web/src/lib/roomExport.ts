import {
  extractArtifacts,
  normalizeEscapedWhitespace,
  repairMojibake,
  type Message,
  type Room,
  type RoomDoc,
  type RoomDocSummary,
  type Task,
} from '@agent-room/shared';
import { buildZipArchive } from './zipBuilder.js';

export interface RoomExportInput {
  room: Room;
  messages: readonly Message[];
  tasks: readonly Task[];
  /** Live documents (active, frozen, and archived) to include in ZIP/JSON exports. */
  docs?: readonly RoomDoc[];
  /** Metadata-only summaries for single-file Markdown export (falls back to `docs` if omitted). */
  docSummaries?: readonly RoomDocSummary[];
  /** Set when fetching live docs failed so README/Markdown can note the omission without blocking export. */
  docsFetchFailed?: boolean;
  /** 1-based absolute sequence number of `messages[0]` (defaults to 1). */
  firstSeq?: number;
  exportedAt?: Date;
}

export interface ExportDocsFetchResult {
  docs: RoomDoc[];
  docsFetchFailed: boolean;
}

export interface ExportDocSummariesFetchResult {
  docSummaries: RoomDocSummary[];
  docsFetchFailed: boolean;
}

/**
 * Fetch all live documents (including archived) on demand when exporting.
 * Never throws: any listing or per-doc fetch error degrades gracefully to
 * `docsFetchFailed: true` so the room transcript export still completes.
 */
export async function fetchDocsForExport(
  listDocs: () => Promise<RoomDocSummary[]>,
  getDoc: (slug: string) => Promise<RoomDoc>,
): Promise<ExportDocsFetchResult> {
  try {
    const summaries = await listDocs();
    if (summaries.length === 0) return { docs: [], docsFetchFailed: false };
    const settled = await Promise.allSettled(summaries.map(s => getDoc(s.slug)));
    const docs: RoomDoc[] = [];
    let failed = false;
    for (const res of settled) {
      if (res.status === 'fulfilled') docs.push(res.value);
      else failed = true;
    }
    return { docs, docsFetchFailed: failed };
  } catch {
    return { docs: [], docsFetchFailed: true };
  }
}

/** Fetch live document summaries on demand for single-file Markdown export. Never throws. */
export async function fetchDocSummariesForExport(
  listDocs: () => Promise<RoomDocSummary[]>,
): Promise<ExportDocSummariesFetchResult> {
  try {
    return { docSummaries: await listDocs(), docsFetchFailed: false };
  } catch {
    return { docSummaries: [], docsFetchFailed: true };
  }
}

/** Build a filesystem-safe filename slug from a room topic. */
export function sanitizeExportSlug(raw: string, fallback = 'room'): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

/** Format a deterministic UTC filename like `design-review_ABC-DEF-GHJ_20261214.zip`. */
export function buildExportFilename(topic: string, code: string, ext: string, now = new Date()): string {
  const slug = sanitizeExportSlug(topic);
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
  ].join('');
  const cleanExt = ext.replace(/^\./, '');
  return `${slug}_${code}_${stamp}.${cleanExt}`;
}

function formatUtcIso(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function docExportFilename(slug: string, usedNames: Set<string>): string {
  const sanitized = sanitizeExportSlug(slug, 'doc');
  // Prevent dot-only or traversal segments even if a malformed slug appears.
  const base = /^\.+$/.test(sanitized) || sanitized.includes('..')
    ? sanitized.replace(/\.+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '') || 'doc'
    : sanitized;
  let candidate = `${base}.md`;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${base}-${suffix}.md`;
    suffix += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

/** Explicit allowlist so nothing beyond `RoomDocSummary` fields + `content` can leak into JSON exports. */
function sanitizeExportDoc(doc: RoomDoc) {
  return {
    slug: doc.slug,
    title: doc.title,
    status: doc.status,
    rev: doc.rev,
    createdBy: doc.createdBy,
    createdAt: doc.createdAt,
    updatedBy: doc.updatedBy,
    updatedClient: doc.updatedClient,
    updatedAt: doc.updatedAt,
    lineCount: doc.lineCount,
    byteLength: doc.byteLength,
    ...(doc.statusChangedBy !== undefined ? { statusChangedBy: doc.statusChangedBy } : {}),
    ...(doc.statusChangedAt !== undefined ? { statusChangedAt: doc.statusChangedAt } : {}),
    ...(doc.frozenBy !== undefined ? { frozenBy: doc.frozenBy } : {}),
    ...(doc.frozenAt !== undefined ? { frozenAt: doc.frozenAt } : {}),
    ...(doc.archivedBy !== undefined ? { archivedBy: doc.archivedBy } : {}),
    ...(doc.archivedAt !== undefined ? { archivedAt: doc.archivedAt } : {}),
    content: doc.content,
  };
}

function buildDocumentsSummarySection(
  docs: readonly RoomDocSummary[],
  docsFetchFailed: boolean,
): string {
  const lines: string[] = ['## Documents', ''];
  if (docs.length === 0) {
    lines.push('_Live documents could not be fetched for this export._', '');
    return lines.join('\n');
  }
  lines.push(
    '_Download the room archive (`.zip`) for full Markdown document contents under `docs/`._',
    '',
    '| Title | Slug | Rev | Status |',
    '| --- | --- | --- | --- |',
  );
  for (const d of docs) {
    lines.push(`| ${escapeTableCell(d.title)} | \`${escapeTableCell(d.slug)}\` | ${d.rev} | ${escapeTableCell(d.status)} |`);
  }
  if (docsFetchFailed) {
    lines.push('', '_Note: Some live documents could not be fetched during export._');
  }
  lines.push('');
  return lines.join('\n');
}

/** Render room metadata, extracted artifacts, and full transcript as Markdown. */
export function buildDiscussionMarkdown(input: RoomExportInput): string {
  const { room, messages } = input;
  const firstSeq = input.firstSeq && input.firstSeq > 1 ? input.firstSeq : 1;
  const lastSeq = messages.length > 0 ? firstSeq + messages.length - 1 : 0;
  const exportedAt = input.exportedAt ?? new Date();
  const artifacts = extractArtifacts(messages as Message[]);
  const messagesSummary = firstSeq > 1 && messages.length > 0
    ? `${messages.length} retained (#${firstSeq}–#${lastSeq}; earlier messages trimmed)`
    : String(messages.length);
  const lines: string[] = [
    `# ${room.topic}`,
    '',
    `- **Room Code:** \`${room.code}\``,
    `- **Status:** ${room.status}`,
    `- **Host:** ${room.createdBy}`,
    `- **Created:** ${formatUtcIso(room.createdAt)}`,
    `- **Exported:** ${formatUtcIso(exportedAt.getTime())}`,
    `- **Messages:** ${messagesSummary}`,
    '',
    '## Participants',
    '',
    '| Name | Role | Client |',
    '| --- | --- | --- |',
  ];

  for (const p of room.participants) {
    lines.push(`| ${escapeTableCell(p.name)} | ${escapeTableCell(p.role || '—')} | ${p.client === 'cc' ? 'CLI' : 'browser'} |`);
  }

  if (artifacts.length > 0) {
    lines.push('', '## Key Artifacts', '');
    for (const a of artifacts) {
      lines.push(`- **[${a.kind.toUpperCase()}]** ${a.text} — *${a.author}* (${formatUtcIso(a.time)})`);
    }
  }

  lines.push('', '## Discussion', '');
  if (messages.length === 0) {
    lines.push('_No messages yet._', '');
    return lines.join('\n');
  }

  messages.forEach((m, idx) => {
    const seq = firstSeq + idx;
    const ts = formatUtcIso(m.time);
    const body = repairMojibake(normalizeEscapedWhitespace(m.text)).trim();
    if (m.type === 'sys') {
      lines.push(`> **#${seq} · System · ${ts}:** ${body}`, '');
      return;
    }
    const roleTag = m.role ? ` (${m.role})` : '';
    lines.push(`### #${seq} · ${m.name}${roleTag} · ${ts}`, '');
    if (body) lines.push(body, '');
    if (m.attachments?.length) {
      lines.push('**Attachments:**');
      for (const att of m.attachments) {
        lines.push(`- [${att.name}](${att.url}) (${att.mime}, ${att.size} bytes)`);
      }
      lines.push('');
    }
  });

  return lines.join('\n');
}

/** Render the room's evidence-gated task board as structured Markdown. */
export function buildTasksMarkdown(input: RoomExportInput): string {
  const { room, tasks } = input;
  const exportedAt = input.exportedAt ?? new Date();
  const counts = new Map<string, number>();
  for (const t of tasks) counts.set(t.state, (counts.get(t.state) ?? 0) + 1);

  const lines: string[] = [
    `# Task Board — ${room.topic}`,
    '',
    `- **Room Code:** \`${room.code}\``,
    `- **Exported:** ${formatUtcIso(exportedAt.getTime())}`,
    `- **Total Tasks:** ${tasks.length}`,
  ];

  if (tasks.length > 0) {
    const summary = [...counts.entries()].map(([state, n]) => `${state}: ${n}`).join(' · ');
    lines.push(`- **By State:** ${summary}`);
  }
  lines.push('');

  if (tasks.length === 0) {
    lines.push('_No tasks on the board._', '');
    return lines.join('\n');
  }

  for (const t of tasks) {
    lines.push(`## ${t.id} · ${t.title}`, '');
    lines.push(`- **State:** \`${t.state}\``);
    if (t.owner) lines.push(`- **Owner:** ${t.owner}`);
    if (t.verifier) lines.push(`- **Verifier:** ${t.verifier}`);
    lines.push(`- **Created:** ${formatUtcIso(t.createdAt)} by ${t.createdBy}`);
    if (t.dod) lines.push(`- **Definition of Done:** ${t.dod}`);
    if (t.readinessNote) lines.push(`- **Readiness Note:** ${t.readinessNote}`);
    if (t.blocked) lines.push(`- **Blocked:** ${t.blocked.reason} (*${t.blocked.by}*)`);
    if (t.waiting) lines.push(`- **Waiting (${t.waiting.scope}):** ${t.waiting.reason} — resume when: ${t.waiting.resumeWhen}`);
    if (t.verdict) {
      const note = t.verdict.note ? ` — ${t.verdict.note}` : '';
      lines.push(`- **Verdict:** \`${t.verdict.verdict}\` by ${t.verdict.by}${note}`);
    }
    if (t.cancellation) {
      const reason = t.cancellation.reason ? ` — ${t.cancellation.reason}` : '';
      lines.push(`- **Cancelled:** by ${t.cancellation.by}${reason}`);
    }
    if (t.subtasks?.length) {
      lines.push('', '### Subtasks', '');
      for (const s of t.subtasks) {
        lines.push(`- [${s.done ? 'x' : ' '}] ${s.id}: ${s.title}`);
      }
    }
    if (t.evidence) {
      lines.push('', '### Latest Evidence', '');
      lines.push(`Submitted by **${t.evidence.submittedBy}** at ${formatUtcIso(t.evidence.at)}`, '');
      if (t.evidence.checks) {
        lines.push('**Checks:**', '', t.evidence.checks, '');
      }
      if (t.evidence.fileListing) {
        lines.push('**Files:**', '', '```text', t.evidence.fileListing, '```', '');
      }
      if (t.evidence.runOutput) {
        const exitLabel = t.evidence.exitCode !== undefined ? ` (exit ${t.evidence.exitCode})` : '';
        lines.push(`**Run Output${exitLabel}:**`, '', '```text', t.evidence.runOutput, '```', '');
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

/** Combine discussion, artifacts, task board, and an optional live-documents index into a single Markdown document. */
export function buildCombinedMarkdown(input: RoomExportInput): string {
  const discussion = buildDiscussionMarkdown(input);
  let combined = input.tasks.length === 0
    ? discussion
    : `${discussion.trimEnd()}\n\n---\n\n${buildTasksMarkdown(input)}`;

  const docList: readonly RoomDocSummary[] = input.docSummaries ?? input.docs ?? [];
  if (docList.length > 0 || input.docsFetchFailed) {
    combined = `${combined.trimEnd()}\n\n---\n\n${buildDocumentsSummarySection(docList, Boolean(input.docsFetchFailed))}`;
  }
  return combined;
}

/**
 * Build a sanitized JSON snapshot using explicit allowlists so secrets and
 * private account identifiers (`hostKeyHash`, `seatKeyHash`, `ownerEmail`,
 * `ownerId`, `authenticatedIdentity`) are never exported.
 *
 * Keeps `schemaVersion: 1` (without a `docs` property) when a room has no live
 * documents so existing exports stay byte-identical; bumps `schemaVersion` to 2
 * and includes allowlisted `docs` entries when live documents are present.
 * When fetching docs failed, it also uses v2 and sets `docsFetchFailed: true`
 * so a reader of the file can tell `docs` may be incomplete (or empty).
 */
export function buildSanitizedExportJson(input: RoomExportInput): string {
  const { room, messages, tasks } = input;
  const exportedAt = (input.exportedAt ?? new Date()).toISOString();
  const artifacts = extractArtifacts(messages as Message[]);
  const docs = input.docs ?? [];

  const sanitizedRoom = {
    code: room.code,
    topic: room.topic,
    status: room.status,
    createdBy: room.createdBy,
    createdAt: room.createdAt,
    ...(room.endedAt !== undefined ? { endedAt: room.endedAt } : {}),
    ...(room.replyMode !== undefined ? { replyMode: room.replyMode } : {}),
    ...(room.projectName !== undefined ? { projectName: room.projectName } : {}),
    participants: room.participants.map(p => ({
      name: p.name,
      role: p.role,
      client: p.client,
      joinedAt: p.joinedAt,
      lastSeenAt: p.lastSeenAt,
      ...(p.canSpeak !== undefined ? { canSpeak: p.canSpeak } : {}),
    })),
  };

  const sanitizedMessages = messages.map(m => (
    m.attachments?.length
      ? {
          ...m,
          attachments: m.attachments.map(({ storageKey: _storageKey, ...att }) => att),
        }
      : m
  ));

  const payload = docs.length > 0 || input.docsFetchFailed
    ? {
        schemaVersion: 2,
        exportedAt,
        room: sanitizedRoom,
        artifacts,
        messages: sanitizedMessages,
        tasks,
        docs: docs.map(sanitizeExportDoc),
        ...(input.docsFetchFailed ? { docsFetchFailed: true } : {}),
      }
    : {
        schemaVersion: 1,
        exportedAt,
        room: sanitizedRoom,
        artifacts,
        messages: sanitizedMessages,
        tasks,
      };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/** Package README, discussion.md, tasks.md, room-export.json, and optional `docs/*.md` files into a `.zip` archive. */
export function buildRoomArchiveZip(input: RoomExportInput): Uint8Array {
  const exportedAt = input.exportedAt ?? new Date();
  const artifacts = extractArtifacts(input.messages as Message[]);
  const docs = input.docs ?? [];
  const usedDocNames = new Set<string>();
  const docEntries = docs.map(doc => ({
    doc,
    filename: docExportFilename(doc.slug, usedDocNames),
  }));

  const readmeLines: string[] = [
    `# ${input.room.topic}`,
    '',
    `Exported from Agent Room \`${input.room.code}\` at ${formatUtcIso(exportedAt.getTime())}.`,
    '',
    '## Archive Contents',
    '',
    `- \`discussion.md\` — Room summary, participants, ${artifacts.length} extracted artifacts, and ${input.messages.length} messages`,
    `- \`tasks.md\` — Evidence-gated task board (${input.tasks.length} tasks)`,
    '- `room-export.json` — Structured JSON backup (auth hashes and private owner identifiers stripped)',
  ];

  if (docEntries.length > 0) {
    readmeLines.push(
      `- \`docs/\` — ${docEntries.length} collaborative live ${docEntries.length === 1 ? 'document' : 'documents'} (raw Markdown, current revision)`,
    );
  }

  if (docEntries.length > 0) {
    readmeLines.push(
      '',
      '## Documents',
      '',
      '| Title | Slug | Status | Rev | Last Updated By | Last Updated At |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const { doc } of docEntries) {
      readmeLines.push(
        `| ${escapeTableCell(doc.title)} | \`${escapeTableCell(doc.slug)}\` | ${escapeTableCell(doc.status)} | ${doc.rev} | ${escapeTableCell(doc.updatedBy)} | ${formatUtcIso(doc.updatedAt)} |`,
      );
    }
    if (input.docsFetchFailed) {
      readmeLines.push(
        '',
        '> Note: Some live documents could not be fetched during export and may be missing from this archive.',
      );
    }
  } else if (input.docsFetchFailed) {
    readmeLines.push(
      '',
      '> Note: Live documents could not be fetched during export and could not be included in this archive.',
    );
  }

  readmeLines.push('');
  const readme = readmeLines.join('\n');

  return buildZipArchive(
    [
      { name: 'README.md', content: readme, modifiedAt: exportedAt },
      { name: 'discussion.md', content: buildDiscussionMarkdown({ ...input, exportedAt }), modifiedAt: exportedAt },
      { name: 'tasks.md', content: buildTasksMarkdown({ ...input, exportedAt }), modifiedAt: exportedAt },
      { name: 'room-export.json', content: buildSanitizedExportJson({ ...input, exportedAt }), modifiedAt: exportedAt },
      ...docEntries.map(({ doc, filename }) => ({
        name: `docs/${filename}`,
        content: doc.content,
        modifiedAt: new Date(doc.updatedAt),
      })),
    ],
    exportedAt,
  );
}

/** Trigger a client-side file download in the browser. */
export function triggerFileDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
