import { Avatar } from './Avatar.js';
import { createContext, memo, useContext, useMemo, useState, type ReactNode } from 'react';
import type { Message, MessageAttachment } from '@agent-room/shared';
import { normalizeEscapedWhitespace, repairMojibake } from '@agent-room/shared';
import { mentionTokenSource } from '../lib/mentions.js';

interface Props {
  message: Message;
  self: boolean;
  // When the same display name is held by multiple clients in the room (e.g.
  // "Robin · web" and "Robin · cc"), the parent passes the set of ambiguous
  // names so we can disambiguate by suffixing with the client kind.
  ambiguousNames?: Set<string>;
}

/**
 * Names held by more than one client in the room ("Robin" on web and as an
 * agent), which bubbles show as "Robin · web" / "Robin · cc".
 */
export function ambiguousParticipantNames(participants: ReadonlyArray<{ name: string; client: string }>): Set<string> {
  const byName = new Map<string, Set<string>>();
  for (const p of participants) {
    if (!byName.has(p.name)) byName.set(p.name, new Set());
    byName.get(p.name)!.add(p.client);
  }
  const ambiguous = new Set<string>();
  for (const [name, clients] of byName) if (clients.size > 1) ambiguous.add(name);
  return ambiguous;
}

// Memoized: the room re-renders on every keystroke in the draft box, and a
// long history must not re-render with it. Props are a message object that
// keeps its identity, a boolean, and a set the room keeps stable.
/**
 * Names of the people in the room, one per line, so a mention of a spaced
 * name ("@x t d") lights up whole. A string rather than an array: its value
 * only changes when the roster does, so memoized bubbles stay memoized.
 */
const MentionNamesContext = createContext<string>('');
export const MentionNamesProvider = MentionNamesContext.Provider;

export const Bubble = memo(function Bubble({ message, self, ambiguousNames }: Props) {
  if (message.type === 'sys') {
    return (
      <div className="mx-auto max-w-[min(620px,92%)] rounded-full border border-border-faint bg-surface px-3 py-1.5 text-center text-[11px] font-semibold text-ink-soft shadow-sm">
        {systemEventLabel(message)}
      </div>
    );
  }

  const row = self ? 'flex-row-reverse ml-auto' : '';
  const meta = self ? 'justify-end' : '';
  const bubble = self
    ? 'bg-accent-tint border border-accent-tint-border text-accent-deep rounded-bl-[14px] rounded-br-[4px]'
    : 'bg-surface-sunken text-ink rounded-bl-[4px] rounded-br-[14px]';
  const ambiguous = ambiguousNames?.has(message.name);
  return (
    <div className={`flex gap-2 max-w-[min(640px,86%)] ${row}`}>
      <Avatar initials={message.initials} color={message.color} size="md" />
      <div className="min-w-0">
        <div className={`text-[9px] text-ink-faint font-medium flex gap-1.5 mb-1 ${meta}`}>
          <span className="font-semibold text-ink-muted">{message.name}</span>
          {ambiguous && <span className="text-ink-faint">· {message.client}</span>}
          {message.role && <span>· {message.role}</span>}
          <span>· {new Date(message.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
        </div>
        <div className={`px-3 py-2 text-[13px] leading-relaxed rounded-t-[14px] break-words ${bubble}`}>
          {message.text.trim() && <MessageText text={message.text} />}
          {message.attachments?.length ? <AttachmentList attachments={message.attachments} /> : null}
        </div>
      </div>
    </div>
  );
});

function systemEventLabel(message: Message): string {
  const eventType = message.metadata?.eventType;
  const target = message.metadata?.targetAgentName ? `@${message.metadata.targetAgentName}` : '';
  if (eventType === 'mode_changed') {
    const mode = message.metadata?.modeAtSend;
    return mode ? `Reply mode changed to ${mode}` : message.text;
  }
  if (eventType === 'timed_out' && target) return `${target} timed out and was skipped`;
  if (eventType === 'skipped_by_host' && target) return `${target} was skipped by host`;
  if (eventType === 'skipped_by_grace' && target) return `${target} was preempted by supplement (lead grace elapsed)`;
  if (eventType === 'host_invoked' && target) return `${target} was asked by host`;
  if (eventType === 'moderator_dispatched' && target) return `${target} was assigned by moderator`;
  if (eventType === 'lead_left' && target) return `${target} left. Switched to Open mode`;
  if (eventType === 'moderator_left' && target) return `${target} left. Switched to Open mode`;
  if (eventType === 'moderator_fallback') return 'Moderator unavailable. Switched to Open mode';
  return message.text;
}

function AttachmentList({ attachments }: { attachments: MessageAttachment[] }) {
  return (
    <div className="mt-2 space-y-2">
      {attachments.map(attachment => (
        attachment.type === 'image'
          ? <ImageAttachment key={attachment.id} attachment={attachment} />
          : <FileAttachment key={attachment.id} attachment={attachment} />
      ))}
    </div>
  );
}

function ImageAttachment({ attachment }: { attachment: MessageAttachment }) {
  return (
    <div className="overflow-hidden rounded-lg border border-black/10 bg-black/5">
      <a href={attachment.url} target="_blank" rel="noreferrer" className="block">
        <img src={attachment.url} alt={attachment.name} className="max-h-64 w-full object-contain" />
      </a>
      <div className="flex items-center justify-between gap-2 border-t border-black/10 px-2 py-1.5 text-[10px]">
        <div className="min-w-0">
          <div className="truncate font-semibold">{attachment.name}</div>
          <div className="opacity-60">{formatBytes(attachment.size)} · {fileTypeLabel(attachment)}</div>
        </div>
        <AttachmentActions attachment={attachment} />
      </div>
    </div>
  );
}

function FileAttachment({ attachment }: { attachment: MessageAttachment }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-black/10 bg-black/5 px-3 py-2 text-[11px]">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-white/70 font-bold text-[10px] text-ink-muted">
        {fileTypeLabel(attachment)}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate font-semibold">{attachment.name}</div>
        <div className="opacity-60">{formatBytes(attachment.size)} · {attachment.mime}</div>
      </div>
      <AttachmentActions attachment={attachment} />
    </div>
  );
}

function AttachmentActions({ attachment }: { attachment: MessageAttachment }) {
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <a
        href={attachment.url}
        target="_blank"
        rel="noreferrer"
        className="rounded-md border border-black/10 bg-white/70 px-2 py-1 font-semibold hover:bg-white"
      >
        Open
      </a>
      <a
        href={attachment.url}
        download={attachment.name}
        className="rounded-md bg-ink px-2 py-1 font-semibold text-white hover:bg-ink-soft"
      >
        Download
      </a>
    </div>
  );
}

function fileTypeLabel(attachment: MessageAttachment): string {
  const name = attachment.name.toLowerCase();
  const mime = attachment.mime.toLowerCase();
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'PDF';
  if (mime === 'text/html' || name.endsWith('.html') || name.endsWith('.htm')) return 'HTML';
  if (mime === 'text/csv' || name.endsWith('.csv')) return 'CSV';
  if (mime.includes('spreadsheetml') || mime === 'application/vnd.ms-excel' || name.endsWith('.xlsx') || name.endsWith('.xls')) return 'XLS';
  if (mime.includes('wordprocessingml') || name.endsWith('.docx')) return 'DOC';
  if (mime.startsWith('image/')) return 'IMG';
  if (mime === 'application/zip' || name.endsWith('.zip')) return 'ZIP';
  if (mime === 'application/json' || name.endsWith('.json')) return 'JSON';
  if (mime === 'text/markdown' || name.endsWith('.md')) return 'MD';
  if (mime.startsWith('text/') || name.endsWith('.txt')) return 'TXT';
  return 'FILE';
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

// Sandboxed preview for HTML an agent writes in an ```html block. It is only
// text rendered in an iframe with no same-origin access, so it cannot read or
// touch the room.
function HtmlPreview({ html }: { html: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-1">
      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => setOpen(o => !o)}
          aria-expanded={open}
          className="rounded-md border border-border bg-surface px-2 py-1 text-[11px] font-semibold text-ink-muted hover:text-accent"
        >
          {open ? 'Hide preview' : 'Preview HTML'}
        </button>
      </div>
      {open && (
        <iframe
          title="HTML preview"
          sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
          srcDoc={html}
          className="h-64 w-full rounded-lg border border-border bg-white"
        />
      )}
    </div>
  );
}

function CodeBlock({ lines, lang }: { lines: string[]; lang?: string }) {
  const code = lines.join('\n');
  const langKey = (lang ?? '').trim().toLowerCase().replace(/^\./, '');
  const isHtml = langKey === 'html' || langKey === 'htm'
    || (!langKey && /^\s*(<!doctype html|<html[\s>])/i.test(code));
  return (
    <div className="space-y-1">
      {/* Phones: soft-wrap long lines, since sideways scroll inside a bubble is
          easy to miss. Wider screens keep the original line breaks. */}
      <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words sm:whitespace-pre sm:break-normal rounded-lg bg-ink text-white/90 px-3 py-2 text-[11px] leading-relaxed">
        <code>{code}</code>
      </pre>
      {isHtml && code.trim() && <HtmlPreview html={code} />}
    </div>
  );
}

function MessageText({ text }: { text: string }) {
  // repairMojibake: messages stored before the send path repaired a latin1
  // round-trip still render as the text their author meant.
  const blocks = useMemo(() => parseBlocks(repairMojibake(normalizeEscapedWhitespace(text))), [text]);
  const mentionNames = useContext(MentionNamesContext);

  return (
    <div className="space-y-2">
      {blocks.map((block, index) => {
        if (block.type === 'code') {
          return <CodeBlock key={index} lines={block.lines} lang={block.lang} />;
        }

        if (block.type === 'list') {
          const ordered = block.items.every(item => /^\d+[.)]\s+/.test(item));
          const ListTag = ordered ? 'ol' : 'ul';
          return (
            <ListTag key={index} className={`${ordered ? 'list-decimal' : 'list-disc'} pl-5 space-y-1`}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>{renderInline(item.replace(/^(\d+[.)]|[-*•])\s+/, ''), mentionNames)}</li>
              ))}
            </ListTag>
          );
        }

        if (block.type === 'heading') {
          return (
            <div key={index} className="font-semibold text-[13px] text-current">
              {renderInline(block.text.replace(/^#{1,3}\s*/, ''), mentionNames)}
            </div>
          );
        }

        if (block.type === 'table') {
          return (
            <div key={index} className="overflow-x-auto rounded-lg border border-current/15 bg-white/60 text-current">
              <table className="w-full text-[12px] leading-snug">
                <thead className="border-b border-current/15 bg-current/5">
                  <tr>
                    {block.header.map((cell, cellIndex) => (
                      <th key={cellIndex} scope="col" className="px-3 py-1.5 text-left font-semibold whitespace-nowrap">
                        {renderInline(cell, mentionNames)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr key={rowIndex} className={rowIndex < block.rows.length - 1 ? 'border-b border-current/10' : ''}>
                      {row.map((cell, cellIndex) => (
                        <td key={cellIndex} className="px-3 py-1.5 align-top">
                          {renderInline(cell, mentionNames)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }

        return (
          <p key={index} className="whitespace-pre-wrap">
            {renderInline(block.text, mentionNames)}
          </p>
        );
      })}
    </div>
  );
}

type TextBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'heading'; text: string }
  | { type: 'list'; items: string[] }
  | { type: 'code'; lines: string[]; lang?: string }
  | { type: 'table'; header: string[]; rows: string[][] };

// A markdown table separator looks like `|---|:---:|---:|`. Cells contain
// only dashes (and optional leading/trailing colons for alignment), separated
// by pipes.
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function splitTableRow(line: string): string[] {
  // Trim a leading/trailing pipe, then split on the rest. This way both
  // `| a | b |` and `a | b` produce ["a", "b"].
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map(cell => cell.trim());
}

function parseBlocks(text: string): TextBlock[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: TextBlock[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  let code: string[] | null = null;
  let codeLang: string | undefined;

  function flushParagraph() {
    if (paragraph.length === 0) return;
    const text = paragraph.join('\n').trim();
    if (text) blocks.push({ type: 'paragraph', text });
    paragraph = [];
  }

  function flushList() {
    if (list.length === 0) return;
    blocks.push({ type: 'list', items: list });
    list = [];
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim().startsWith('```')) {
      if (code) {
        blocks.push({ type: 'code', lines: code, lang: codeLang });
        code = null;
        codeLang = undefined;
      } else {
        flushParagraph();
        flushList();
        code = [];
        // Capture the fence's language tag (```python → "python").
        codeLang = line.trim().slice(3).trim() || undefined;
      }
      continue;
    }

    if (code) {
      code.push(line);
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }

    if (/^#{1,3}\s+/.test(line.trim())) {
      flushParagraph();
      flushList();
      blocks.push({ type: 'heading', text: line.trim() });
      continue;
    }

    // Markdown table detection. A header line containing pipes followed by
    // a separator line of `|---|---|` style → consume header + separator +
    // any contiguous body rows into a single table block.
    if (line.includes('|') && lines[i + 1] && TABLE_SEPARATOR_RE.test(lines[i + 1]!)) {
      flushParagraph();
      flushList();
      const header = splitTableRow(line);
      const rows: string[][] = [];
      i += 1; // skip separator
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        if (!next.trim() || !next.includes('|')) break;
        rows.push(splitTableRow(next));
        i += 1;
      }
      blocks.push({ type: 'table', header, rows });
      continue;
    }

    if (/^\s*(?:[-*•]|\d+[.)])\s+/.test(line)) {
      flushParagraph();
      list.push(line.trim());
      continue;
    }

    flushList();
    paragraph.push(line);
  }

  flushParagraph();
  flushList();
  if (code) blocks.push({ type: 'code', lines: code, lang: codeLang });

  return blocks.length ? blocks : [{ type: 'paragraph', text }];
}

// Inline patterns recognized inside a paragraph/list-item:
//   `code`           — monospace
//   **bold**         — strong
//   https://...      — autolinked
//   @name            — participant mention, accent-colored so the
//                      addressed person stands out from the body text
//   [DECISION] x     — chip-style artifact marker (also TODO / STATUS / RESULT)
// The artifact marker chip mirrors extractArtifacts, which recognizes markers
// anywhere on a message line. Capture groups, in order: 1 = artifact marker,
// 2 = mention prefix boundary, 3 = @mention, 4 = code/bold/link. The `u` flag
// lets the mention class match non-ASCII display names (Chinese, etc.).
// Mention names with spaces come from the room roster (MentionNamesContext),
// so the pattern is built per roster and cached.
function inlinePatternFor(names: string): RegExp {
  let pattern = INLINE_PATTERNS.get(names);
  if (!pattern) {
    pattern = new RegExp(
      `${ARTIFACT_SOURCE}|${MENTION_PREFIX_SOURCE}(${mentionTokenSource(names.split('\n'))})|${VALUE_SOURCE}`,
      'giu',
    );
    if (INLINE_PATTERNS.size > 50) INLINE_PATTERNS.clear();
    INLINE_PATTERNS.set(names, pattern);
  }
  return pattern;
}
const ARTIFACT_SOURCE = /(\[(?:DECISION|TODO|STATUS|RESULT)\])/.source;
const MENTION_PREFIX_SOURCE = /(^|[^\p{L}\p{N}_@.-])/u.source;
const VALUE_SOURCE = /(`[^`]+`|\*\*[^*]+\*\*|https?:\/\/[^\s]+)/.source;
const INLINE_PATTERNS = new Map<string, RegExp>();

const ARTIFACT_TONE: Record<string, string> = {
  DECISION: 'bg-emerald-100 text-emerald-800 ring-emerald-200',
  TODO:     'bg-amber-100 text-amber-800 ring-amber-200',
  STATUS:   'bg-blue-100 text-blue-800 ring-blue-200',
  RESULT:   'bg-violet-100 text-violet-800 ring-violet-200',
};

function renderInline(text: string, mentionNames = ''): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const INLINE_PATTERN = inlinePatternFor(mentionNames);
  INLINE_PATTERN.lastIndex = 0;

  while ((match = INLINE_PATTERN.exec(text))) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index));

    const artifactMarker = match[1];
    const mentionPrefix = match[2] ?? '';
    const mention = match[3];
    const value = match[4] ?? '';

    if (artifactMarker) {
      const kind = artifactMarker.slice(1, -1).toUpperCase();
      const tone = ARTIFACT_TONE[kind] ?? 'bg-black/10 text-current ring-black/10';
      nodes.push(
        <span
          key={nodes.length}
          className={`inline-flex items-center rounded-md px-1.5 py-0.5 mr-1 text-[10px] font-bold uppercase tracking-wider ring-1 ring-inset ${tone}`}
        >
          {kind}
        </span>,
      );
    } else if (mention) {
      // @mention — colour the whole "@name" token (including the "@")
      // so the addressed participant pops out of the default body text. The
      // prefix boundary prevents package versions/emails from being highlighted.
      if (mentionPrefix) nodes.push(mentionPrefix);
      nodes.push(
        <span key={nodes.length} className="font-semibold text-accent">
          {mention}
        </span>,
      );
    } else if (value.startsWith('`')) {
      nodes.push(
        // break-all: inline code is usually a filename / identifier with no
        // natural break points — without this a long one (e.g.
        // pet_snacks_release_checklist.docx) can't wrap and runs off the right
        // edge of the bubble on mobile.
        <code key={nodes.length} className="break-all rounded bg-black/10 px-1 py-0.5 text-[.92em]">
          {value.slice(1, -1)}
        </code>,
      );
    } else if (value.startsWith('**')) {
      nodes.push(<strong key={nodes.length}>{value.slice(2, -2)}</strong>);
    } else {
      const trailing = value.match(/[.,;:!?)\]"']+$/)?.[0] ?? '';
      const href = trailing ? value.slice(0, -trailing.length) : value;
      nodes.push(
        <a key={nodes.length} href={href} target="_blank" rel="noreferrer" className="font-semibold underline underline-offset-2">
          {href}
        </a>,
      );
      if (trailing) nodes.push(trailing);
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}
