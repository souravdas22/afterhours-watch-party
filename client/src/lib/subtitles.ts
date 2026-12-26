import type { SubtitleCue } from '../types';

function parseTimestamp(raw: string): number {
  const normalized = raw.trim().replace(',', '.');
  const parts = normalized.split(':');
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    if ([h, m, s].every(Number.isFinite)) return h * 3600 + m * 60 + s;
  } else if (parts.length === 2) {
    const m = Number(parts[0]);
    const s = Number(parts[1]);
    if ([m, s].every(Number.isFinite)) return m * 60 + s;
  }
  return NaN;
}

function stripBasicMarkup(text: string): string {
  // Keep line breaks, remove potentially unsafe tags while allowing clean plain text
  return text
    .replace(/<[^>]+>/g, '')
    .replace(/\{\\[^}]+\}/g, '')
    .trim();
}

export function parseSubtitles(content: string): SubtitleCue[] {
  const cleaned = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = cleaned.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];
  let nextId = 1;

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd());
    if (lines.length === 0) continue;

    const first = lines[0].trim();
    if (first === 'WEBVTT' || first.startsWith('NOTE') || first.startsWith('STYLE') || first.startsWith('REGION')) {
      continue;
    }

    const timeLineIndex = lines.findIndex((line) => line.includes('-->'));
    if (timeLineIndex === -1) continue;

    const timeLine = lines[timeLineIndex];
    const [rawStart, rawEndPart] = timeLine.split('-->');
    if (!rawStart || !rawEndPart) continue;

    const rawEnd = rawEndPart.trim().split(/\s+/)[0];
    const start = parseTimestamp(rawStart);
    const end = parseTimestamp(rawEnd);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

    const textLines = lines
      .slice(timeLineIndex + 1)
      .map(stripBasicMarkup)
      .filter(Boolean);
    if (textLines.length === 0) continue;

    cues.push({
      id: nextId++,
      start,
      end,
      text: textLines.join('\n'),
    });
  }

  cues.sort((a, b) => a.start - b.start);
  return cues;
}

export function findActiveCue(
  cues: SubtitleCue[],
  currentTimeSec: number,
  delaySec = 0,
): SubtitleCue | null {
  if (cues.length === 0) return null;
  const t = currentTimeSec - delaySec;
  let lo = 0;
  let hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cue = cues[mid];
    if (t < cue.start) {
      hi = mid - 1;
    } else if (t > cue.end) {
      lo = mid + 1;
    } else {
      return cue;
    }
  }
  return null;
}
