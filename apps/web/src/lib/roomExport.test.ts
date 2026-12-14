import { describe, expect, it } from 'vitest';
import type { Message, Room, RoomDoc, Task } from '@agent-room/shared';
import {
  buildCombinedMarkdown,
  buildDiscussionMarkdown,
  buildExportFilename,
  buildRoomArchiveZip,
  buildSanitizedExportJson,
  buildTasksMarkdown,
  fetchDocSummariesForExport,
  fetchDocsForExport,
  sanitizeExportSlug,
} from './roomExport.js';

const fixedDate = new Date('2026-12-14T12:00:00Z');

const sampleRoom: Room = {
  code: 'ABC-DEF-GHJ',
  topic: 'API Design: v2 / Launch',
  createdAt: Date.parse('2026-12-14T10:00:00Z'),
  createdBy: 'Robin',
  ownerId: 'usr_secret_123',
  ownerEmail: 'robin@private.example',
  hostKeyHash: 'sha256:host-secret-hash',
  status: 'active',
  version: 3,
  participants: [
    {
      name: 'Robin',
      role: 'host',
      color: '#5B6AFF',
      initials: 'RO',
      client: 'web',
      joinedAt: Date.parse('2026-12-14T10:00:00Z'),
      lastSeenAt: Date.parse('2026-12-14T11:55:00Z'),
      canSpeak: true,
    },
    {
      name: 'Codex',
      role: 'engineer',
      color: '#10B981',
      initials: 'CO',
      client: 'cc',
      joinedAt: Date.parse('2026-12-14T10:01:00Z'),
      lastSeenAt: Date.parse('2026-12-14T11:59:00Z'),
      seatKeyHash: 'sha256:seat-secret-hash',
      authenticatedIdentity: {
        cardFingerprint: 'fp_secret',
        fleetId: 'fleet_1',
        cardName: 'codex-prod',
        scheme: 'mTLS',
        keyId: 'kid_secret',
        verifiedAt: Date.parse('2026-12-14T10:01:00Z'),
      },
    },
  ],
};

const sampleMessages: Message[] = [
  {
    id: 1,
    type: 'msg',
    name: 'Robin',
    initials: 'RO',
    color: '#5B6AFF',
    role: 'host',
    text: '[DECISION] Ship the archive export as zero-dependency PKZIP.',
    client: 'web',
    time: Date.parse('2026-12-14T10:05:00Z'),
    attachments: [
      {
        id: 'att_1',
        type: 'file',
        url: 'https://cdn.example.com/spec.pdf',
        storageKey: 'rooms/ABC-DEF-GHJ/internal-blob-key.pdf',
        name: 'spec.pdf',
        size: 1024,
        mime: 'application/pdf',
        uploadedAt: Date.parse('2026-12-14T10:05:00Z'),
      },
    ],
  },
  {
    id: 2,
    type: 'sys',
    name: 'system',
    initials: 'SY',
    color: '#999',
    role: '',
    text: 'Reply mode changed to sequential',
    client: 'web',
    time: Date.parse('2026-12-14T10:06:00Z'),
  },
];

const sampleTasks: Task[] = [
  {
    id: 'T-01',
    title: 'Implement zip archive builder',
    owner: 'Codex',
    ownerClient: 'cc',
    verifier: 'Claude',
    verifierClient: 'cc',
    dod: 'Unit tests verify CRC-32 and UTF-8 headers',
    state: 'done',
    subtasks: [{ id: 'S-01', title: 'Add CRC-32 table', done: true, updatedAt: Date.parse('2026-12-14T10:15:00Z') }],
    evidence: {
      fileListing: 'apps/web/src/lib/zipBuilder.ts',
      fileExcerpt: 'export function buildZipArchive() {}',
      runOutput: '3 passed',
      exitCode: 0,
      submittedBy: 'Codex',
      submittedClient: 'cc',
      at: Date.parse('2026-12-14T10:20:00Z'),
    },
    verdict: {
      verdict: 'done',
      note: 'Verified CRC and UTF-8 round-trip',
      by: 'Claude',
      byClient: 'cc',
      at: Date.parse('2026-12-14T10:25:00Z'),
    },
    createdBy: 'Robin',
    createdAt: Date.parse('2026-12-14T10:10:00Z'),
    updatedAt: Date.parse('2026-12-14T10:25:00Z'),
  },
];

const sampleDocs: RoomDoc[] = [
  {
    slug: 'api-contract',
    title: 'API Contract',
    status: 'active',
    rev: 3,
    createdBy: 'Robin',
    createdAt: Date.parse('2026-12-14T10:10:00Z'),
    updatedBy: 'Codex',
    updatedClient: 'cc',
    updatedAt: Date.parse('2026-12-14T11:30:00Z'),
    lineCount: 4,
    byteLength: 56,
    content: '# API Contract\n\n## Endpoints\nGET /v1/health\n',
  },
  {
    slug: 'release-checklist',
    title: 'Release Checklist',
    status: 'frozen',
    rev: 2,
    createdBy: 'Robin',
    createdAt: Date.parse('2026-12-14T10:20:00Z'),
    updatedBy: 'Robin',
    updatedClient: 'web',
    updatedAt: Date.parse('2026-12-14T11:00:00Z'),
    statusChangedBy: 'Robin',
    statusChangedAt: Date.parse('2026-12-14T11:10:00Z'),
    frozenBy: 'Robin',
    frozenAt: Date.parse('2026-12-14T11:10:00Z'),
    lineCount: 2,
    byteLength: 27,
    content: '# Checklist\n- [x] Ship PR 3',
  },
  {
    slug: 'old-draft',
    title: 'Old Draft | Superseded',
    status: 'archived',
    rev: 1,
    createdBy: 'Codex',
    createdAt: Date.parse('2026-12-14T10:05:00Z'),
    updatedBy: 'Codex',
    updatedClient: 'cc',
    updatedAt: Date.parse('2026-12-14T10:05:00Z'),
    statusChangedBy: 'Robin',
    statusChangedAt: Date.parse('2026-12-14T10:40:00Z'),
    archivedBy: 'Robin',
    archivedAt: Date.parse('2026-12-14T10:40:00Z'),
    lineCount: 1,
    byteLength: 21,
    content: 'Legacy archived notes',
  },
];

describe('roomExport', () => {
  it('sanitizes filenames across unsafe path characters', () => {
    expect(sanitizeExportSlug('API Design: v2 / Launch')).toBe('API-Design-v2-Launch');
    expect(sanitizeExportSlug('   ///   ')).toBe('room');
    expect(buildExportFilename(sampleRoom.topic, sampleRoom.code, 'zip', fixedDate))
      .toBe('API-Design-v2-Launch_ABC-DEF-GHJ_20261214.zip');
  });

  it('renders discussion, extracted artifacts, and task board to Markdown', () => {
    const discussion = buildDiscussionMarkdown({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, exportedAt: fixedDate });
    expect(discussion).toContain('# API Design: v2 / Launch');
    expect(discussion).toContain('## Key Artifacts');
    expect(discussion).toContain('**[DECISION]**');
    expect(discussion).toContain('### #1 · Robin (host)');
    expect(discussion).toContain('> **#2 · System');

    const tasksMd = buildTasksMarkdown({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, exportedAt: fixedDate });
    expect(tasksMd).toContain('## T-01 · Implement zip archive builder');
    expect(tasksMd).toContain('- [x] S-01: Add CRC-32 table');
    expect(tasksMd).toContain('`done` by Claude');

    const combined = buildCombinedMarkdown({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, exportedAt: fixedDate });
    expect(combined).toContain('## Discussion');
    expect(combined).toContain('# Task Board — API Design: v2 / Launch');

    const trimmed = buildDiscussionMarkdown({
      room: sampleRoom,
      messages: sampleMessages,
      tasks: sampleTasks,
      firstSeq: 41,
      exportedAt: fixedDate,
    });
    expect(trimmed).toContain('2 retained (#41–#42; earlier messages trimmed)');
    expect(trimmed).toContain('### #41 · Robin (host)');
    expect(trimmed).toContain('> **#42 · System');
  });

  it('strips secret hashes, private owner identifiers, and internal attachment storageKey from JSON exports', () => {
    const raw = buildSanitizedExportJson({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, exportedAt: fixedDate });
    expect(raw).not.toContain('host-secret-hash');
    expect(raw).not.toContain('seat-secret-hash');
    expect(raw).not.toContain('robin@private.example');
    expect(raw).not.toContain('usr_secret_123');
    expect(raw).not.toContain('fp_secret');
    expect(raw).not.toContain('internal-blob-key.pdf');
    expect(raw).toContain('https://cdn.example.com/spec.pdf');

    const parsed = JSON.parse(raw) as {
      schemaVersion: number;
      room: Record<string, unknown>;
      artifacts: unknown[];
      messages: unknown[];
      tasks: unknown[];
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.room.code).toBe('ABC-DEF-GHJ');
    expect(parsed.artifacts).toHaveLength(1);
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.tasks).toHaveLength(1);
  });

  it('packages README.md, discussion.md, tasks.md, and room-export.json into a valid .zip archive', () => {
    const zip = buildRoomArchiveZip({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, exportedAt: fixedDate });
    const text = new TextDecoder().decode(zip);
    expect(zip[0]).toBe(0x50); // 'P'
    expect(zip[1]).toBe(0x4b); // 'K'
    expect(text).toContain('README.md');
    expect(text).toContain('discussion.md');
    expect(text).toContain('tasks.md');
    expect(text).toContain('room-export.json');
    expect(text).not.toContain('host-secret-hash');
    expect(text).not.toContain('docs/');
  });

  it('produces byte-identical ZIP, JSON, and Markdown output when a room has no live docs', () => {
    const zipWithout = buildRoomArchiveZip({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, exportedAt: fixedDate });
    const zipEmpty = buildRoomArchiveZip({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, docs: [], exportedAt: fixedDate });
    expect(zipEmpty).toEqual(zipWithout);

    const jsonWithout = buildSanitizedExportJson({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, exportedAt: fixedDate });
    const jsonEmpty = buildSanitizedExportJson({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, docs: [], exportedAt: fixedDate });
    expect(jsonEmpty).toBe(jsonWithout);
    expect(JSON.parse(jsonEmpty).schemaVersion).toBe(1);
    expect('docs' in JSON.parse(jsonEmpty)).toBe(false);

    const mdWithout = buildCombinedMarkdown({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, exportedAt: fixedDate });
    const mdEmpty = buildCombinedMarkdown({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, docs: [], docSummaries: [], exportedAt: fixedDate });
    expect(mdEmpty).toBe(mdWithout);
    expect(mdEmpty).not.toContain('## Documents');
  });

  it('includes active, frozen, and archived docs under docs/<slug>.md, README table, and schema v2 allowlisted JSON', () => {
    // Attach an extra internal field (e.g. idempotencyLog) to confirm strict allowlist stripping.
    const docsWithInternal = sampleDocs.map((d, i) => (
      i === 0 ? { ...d, idempotencyLog: [['secret-idem-key', 3, 'hash']] } as RoomDoc : d
    ));
    const endedRoom: Room = { ...sampleRoom, status: 'ended', endedAt: Date.parse('2026-12-14T11:58:00Z') };

    const zip = buildRoomArchiveZip({
      room: endedRoom,
      messages: sampleMessages,
      tasks: sampleTasks,
      docs: docsWithInternal,
      exportedAt: fixedDate,
    });
    const text = new TextDecoder().decode(zip);

    // Raw Markdown files under docs/ for active, frozen, AND archived docs
    expect(text).toContain('docs/api-contract.md');
    expect(text).toContain('docs/release-checklist.md');
    expect(text).toContain('docs/old-draft.md');
    expect(text).toContain('# API Contract\n\n## Endpoints\nGET /v1/health\n');
    expect(text).toContain('Legacy archived notes');

    // README table with title, slug, status, rev, last updated by, last updated at
    expect(text).toContain('| Title | Slug | Status | Rev | Last Updated By | Last Updated At |');
    expect(text).toContain('| API Contract | `api-contract` | active | 3 | Codex | 2026-12-14 11:30:00 UTC |');
    expect(text).toContain('| Release Checklist | `release-checklist` | frozen | 2 | Robin | 2026-12-14 11:00:00 UTC |');
    expect(text).toContain('| Old Draft \\| Superseded | `old-draft` | archived | 1 | Codex | 2026-12-14 10:05:00 UTC |');

    // JSON schema v2 with allowlisted doc fields + content and no internal fields leaked
    const rawJson = buildSanitizedExportJson({
      room: endedRoom,
      messages: sampleMessages,
      tasks: sampleTasks,
      docs: docsWithInternal,
      exportedAt: fixedDate,
    });
    expect(rawJson).not.toContain('secret-idem-key');
    expect(rawJson).not.toContain('idempotencyLog');
    const parsed = JSON.parse(rawJson) as { schemaVersion: number; docs: Array<Record<string, unknown>> };
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.docs).toHaveLength(3);
    expect(parsed.docs[0]).toMatchObject({
      slug: 'api-contract',
      title: 'API Contract',
      status: 'active',
      rev: 3,
      updatedBy: 'Codex',
      content: '# API Contract\n\n## Endpoints\nGET /v1/health\n',
    });
    expect(parsed.docs[2]).toMatchObject({
      slug: 'old-draft',
      status: 'archived',
      archivedBy: 'Robin',
      content: 'Legacy archived notes',
    });

    // Single-file Markdown lists docs and points to ZIP without inlining full doc content
    const combinedMd = buildCombinedMarkdown({
      room: endedRoom,
      messages: sampleMessages,
      tasks: sampleTasks,
      docs: docsWithInternal,
      exportedAt: fixedDate,
    });
    expect(combinedMd).toContain('## Documents');
    expect(combinedMd).toContain('`.zip`');
    expect(combinedMd).toContain('| API Contract | `api-contract` | 3 | active |');
    expect(combinedMd).toContain('| Old Draft \\| Superseded | `old-draft` | 1 | archived |');
    expect(combinedMd).not.toContain('GET /v1/health');
    expect(combinedMd).not.toContain('Legacy archived notes');
  });

  it('sanitizes and deduplicates doc filenames in ZIP archives', () => {
    const unsafeDocs: RoomDoc[] = [
      { ...sampleDocs[0]!, slug: '../escape/path:bad' },
      { ...sampleDocs[1]!, slug: 'a'.repeat(52) },
      { ...sampleDocs[2]!, slug: `${'a'.repeat(51)}b` },
    ];
    const zip = buildRoomArchiveZip({
      room: sampleRoom,
      messages: sampleMessages,
      tasks: sampleTasks,
      docs: unsafeDocs,
      exportedAt: fixedDate,
    });
    const text = new TextDecoder().decode(zip);
    expect(text).not.toContain('docs/..');
    expect(text).toContain('docs/escape-path-bad.md');
    expect(text).toContain(`docs/${'a'.repeat(48)}.md`);
    expect(text).toContain(`docs/${'a'.repeat(48)}-2.md`);
  });

  it('degrades gracefully when fetching docs fails without blocking chat export', async () => {
    // Total listing failure
    const totalFail = await fetchDocsForExport(
      async () => { throw new Error('redis down'); },
      async () => sampleDocs[0]!,
    );
    expect(totalFail).toEqual({ docs: [], docsFetchFailed: true });

    // Partial per-doc fetch failure still returns the docs that succeeded
    const partialFail = await fetchDocsForExport(
      async () => sampleDocs.slice(0, 2),
      async slug => {
        if (slug === 'release-checklist') throw new Error('timeout');
        return sampleDocs[0]!;
      },
    );
    expect(partialFail.docs.map(d => d.slug)).toEqual(['api-contract']);
    expect(partialFail.docsFetchFailed).toBe(true);

    // Summary-only failure helper
    const summaryFail = await fetchDocSummariesForExport(async () => { throw new Error('offline'); });
    expect(summaryFail).toEqual({ docSummaries: [], docsFetchFailed: true });

    // ZIP still completes with discussion + tasks + JSON, no empty docs/, and README failure note
    const zip = buildRoomArchiveZip({
      room: sampleRoom,
      messages: sampleMessages,
      tasks: sampleTasks,
      docs: totalFail.docs,
      docsFetchFailed: totalFail.docsFetchFailed,
      exportedAt: fixedDate,
    });
    const text = new TextDecoder().decode(zip);
    expect(text).toContain('discussion.md');
    expect(text).toContain('tasks.md');
    expect(text).toContain('room-export.json');
    expect(text).not.toContain('docs/');
    expect(text).toContain('Live documents could not be fetched during export and could not be included');

    // Combined Markdown also notes fetch failure cleanly
    const md = buildCombinedMarkdown({
      room: sampleRoom,
      messages: sampleMessages,
      tasks: sampleTasks,
      docSummaries: summaryFail.docSummaries,
      docsFetchFailed: summaryFail.docsFetchFailed,
      exportedAt: fixedDate,
    });
    expect(md).toContain('## Discussion');
    expect(md).toContain('Live documents could not be fetched');

    // JSON marks the failure instead of looking like a room with no docs
    const failedJson = JSON.parse(buildSanitizedExportJson({
      room: sampleRoom,
      messages: sampleMessages,
      tasks: sampleTasks,
      docs: totalFail.docs,
      docsFetchFailed: totalFail.docsFetchFailed,
      exportedAt: fixedDate,
    })) as { schemaVersion: number; docs: unknown[]; docsFetchFailed?: boolean };
    expect(failedJson.schemaVersion).toBe(2);
    expect(failedJson.docs).toEqual([]);
    expect(failedJson.docsFetchFailed).toBe(true);

    const partialJson = JSON.parse(buildSanitizedExportJson({
      room: sampleRoom,
      messages: sampleMessages,
      tasks: sampleTasks,
      docs: partialFail.docs,
      docsFetchFailed: partialFail.docsFetchFailed,
      exportedAt: fixedDate,
    })) as { docs: { slug: string }[]; docsFetchFailed?: boolean };
    expect(partialJson.docs.map(d => d.slug)).toEqual(['api-contract']);
    expect(partialJson.docsFetchFailed).toBe(true);
  });

  it('stamps each docs/<slug>.md entry with the doc\'s last update time, not the export time', () => {
    const zip = buildRoomArchiveZip({
      room: sampleRoom,
      messages: sampleMessages,
      tasks: sampleTasks,
      docs: sampleDocs,
      exportedAt: fixedDate,
    });
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const text = new TextDecoder('latin1').decode(zip);
    const dos = (d: Date) => ({
      time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
      date: ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
    });
    for (const doc of sampleDocs) {
      const name = `docs/${doc.slug}.md`;
      // Local file header: signature PK\x03\x04, then the name starts at +30.
      const header = text.indexOf(`PK\x03\x04`, text.indexOf(name) - 30) ;
      expect(text.slice(header + 30, header + 30 + name.length)).toBe(name);
      const expected = dos(new Date(doc.updatedAt));
      expect(view.getUint16(header + 10, true)).toBe(expected.time);
      expect(view.getUint16(header + 12, true)).toBe(expected.date);
    }
    // Sanity: the docs were not all updated at export time.
    expect(sampleDocs.some(d => d.updatedAt !== fixedDate.getTime())).toBe(true);
  });
});
