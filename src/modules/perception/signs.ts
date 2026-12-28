/**
 * Pure sign-text discovery & semantic rule parser for passive world awareness.
 *
 * Zero I/O, zero Node built-ins, zero `any`.
 * Turns raw observed sign text (front & back lines from vanilla or modded
 * signs) into structured `ObservedSign` records and optional zone/access rules
 * (for example "这是农场 闲人勿进" -> `kind: 'farm'`, `allowEnter: false`).
 */
import { copyVec3 } from './geometry.ts';
import type { Vec3 } from './types.ts';
import type { ZoneKind, ZonePolicyOverrides } from './zones.ts';

export interface RawSignObservation {
  readonly position: Vec3;
  readonly block?: string;
  readonly frontLines?: readonly string[];
  readonly backLines?: readonly string[];
  readonly text?: string;
}

export interface ParsedSignDirective {
  readonly hasRule: boolean;
  readonly kind?: ZoneKind;
  readonly noEntry: boolean;
  readonly noBreak: boolean;
  readonly publicUse: boolean;
  readonly allowMine: boolean;
  readonly label?: string;
  readonly summary: string;
  readonly policyOverrides?: ZonePolicyOverrides;
}

export interface ObservedSign {
  readonly id: string;
  readonly position: Vec3;
  readonly block: string;
  readonly frontLines: readonly string[];
  readonly backLines: readonly string[];
  readonly text: string;
  readonly parsed: ParsedSignDirective;
  readonly linkedZoneId?: string;
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
}

const FARM_RE = /农场|农田|菜园|菜地|麦田|果园|牧场|养殖|温室|田地|耕地|\bfarm\b|\bfarmland\b|\bcrop|\bgarden\b|\bbarn\b|\branch\b/i;
const MINE_RE = /矿区|矿井|矿洞|采矿|挖矿|矿场|\bmine\b|\bmining\b|\bquarry\b|\bshaft\b/i;
const PUBLIC_RE = /公共|公用|共享|出生点|驿站|客栈|免费用|大家用|随便用|公益|共用|自取|\bpublic\b|\bshared\b|\bcommunity\b|\bspawn\b|\bfree to use\b/i;
const PROTECTED_RE = /禁区|保护区|文物|景观保护|\bprotected\b|\brestricted area\b|\bforbidden\b/i;
const PLAYER_BUILD_RE = /私人|私家|我家|我的家|房子|小屋|别墅|住宅|别碰|私产|\bprivate\b|\bmy house\b|\bmy home\b|\bmy base\b/i;
const STORAGE_RE = /仓库|储藏|物资室|箱子区|\bstorage\b|\bwarehouse\b/i;

const NO_ENTRY_RE = /闲人勿进|禁止进入|禁止入内|禁止通行|严禁入内|请勿入内|勿进|勿入|莫入|别进|不准进|不可进入|不得入内|私人领地|非请勿入|禁区|\bno entry\b|\bdo not enter\b|\bdon't enter\b|\bkeep out\b|\boff[- ]?limits\b|\bno trespassing\b|\brestricted\b|\bprivate\b/i;
const NO_BREAK_RE = /禁止破坏|请勿破坏|勿破坏|不要拆|别拆|禁拆|禁止挖|不要挖|禁采|勿动|不要破坏|\bno grief\b|\bdo not break\b|\bdon't break\b|\bno mining\b|\bdo not touch\b/i;
const PUBLIC_USE_RE = /公共|公用|共享|随便用|免费|欢迎使用|自取|可拿|可存|共用|\bpublic\b|\bshared\b|\bfree to use\b|\bwelcome\b|\bhelp yourself\b/i;
const ALLOW_MINE_RE = /矿区|矿井|矿洞|可采矿|可挖矿|来挖矿|采矿区|\bmine here\b|\bmining zone\b|\bquarry\b/i;

const FORMATTING_CODE_RE = /§[0-9a-fk-or]/gi;

export function cleanSignLine(raw: string): string {
  return raw.replace(FORMATTING_CODE_RE, '').replace(/\s+/g, ' ').trim();
}

export function normalizeSignLines(lines: readonly string[] | undefined): readonly string[] {
  if (lines === undefined || lines.length === 0) return [];
  const out: string[] = [];
  for (const line of lines) {
    const clean = cleanSignLine(line);
    if (clean !== '') out.push(clean);
  }
  return out;
}

export function combineSignText(
  frontLines: readonly string[],
  backLines: readonly string[],
  fallbackText?: string,
): string {
  const merged = [...frontLines, ...backLines].filter((line) => line !== '');
  if (merged.length > 0) return merged.join(' / ');
  return fallbackText !== undefined ? cleanSignLine(fallbackText) : '';
}

export function signIdForPosition(pos: Vec3): string {
  return `sign:${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function defaultLabelFromSign(kind: ZoneKind | undefined, text: string): string | undefined {
  const shortText = text.length > 26 ? `${text.slice(0, 26)}…` : text;
  if (kind === undefined) return shortText !== '' ? `告示牌：${shortText}` : undefined;
  switch (kind) {
    case 'farm':
      return `农场（${shortText}）`;
    case 'mine':
      return `矿区（${shortText}）`;
    case 'public_building':
      return `公共建筑（${shortText}）`;
    case 'protected':
      return `保护区（${shortText}）`;
    case 'player_build':
      return `玩家建筑（${shortText}）`;
    case 'base':
      return `基地（${shortText}）`;
  }
}

/**
 * Parses natural-language sign text (Chinese / English) into a structured
 * semantic rule directive. Plain informational signs return `hasRule: false`
 * so they are still surfaced to the LLM without creating false restricted zones.
 */
export function parseSignDirective(rawText: string): ParsedSignDirective {
  const text = cleanSignLine(rawText);
  if (text === '') {
    return {
      hasRule: false,
      noEntry: false,
      noBreak: false,
      publicUse: false,
      allowMine: false,
      summary: '空白告示牌',
    };
  }

  const noEntry = NO_ENTRY_RE.test(text);
  const noBreak = NO_BREAK_RE.test(text);
  const publicUse = !noEntry && PUBLIC_USE_RE.test(text);
  const allowMine = !noEntry && !noBreak && ALLOW_MINE_RE.test(text);

  let kind: ZoneKind | undefined;
  if (FARM_RE.test(text)) kind = 'farm';
  else if (MINE_RE.test(text) && !noBreak && !noEntry) kind = 'mine';
  else if (PUBLIC_RE.test(text) && !noEntry) kind = 'public_building';
  else if (PROTECTED_RE.test(text)) kind = 'protected';
  else if (PLAYER_BUILD_RE.test(text) || (STORAGE_RE.test(text) && noEntry)) kind = 'player_build';
  else if (STORAGE_RE.test(text) && publicUse) kind = 'public_building';
  else if (noEntry) kind = 'protected';
  else if (noBreak) kind = 'player_build';

  const hasRule = kind !== undefined || noEntry || noBreak || publicUse || allowMine;

  let policyOverrides: ZonePolicyOverrides | undefined;
  if (noEntry) {
    policyOverrides = {
      allowEnter: false,
      allowBreak: false,
      allowMine: false,
      allowPlace: false,
      allowPlaceUtility: false,
      allowInteract: false,
      allowTake: false,
      allowStore: false,
      miningPreferred: false,
    };
  } else if (publicUse && kind === 'public_building') {
    policyOverrides = {
      allowEnter: true,
      allowInteract: true,
      allowTake: true,
      allowStore: true,
      allowPlaceUtility: true,
      allowBreak: false,
      allowMine: false,
    };
  } else if (noBreak) {
    policyOverrides = {
      allowBreak: false,
      allowMine: false,
    };
  } else if (allowMine && kind === 'mine') {
    policyOverrides = {
      allowEnter: true,
      allowBreak: true,
      allowMine: true,
      miningPreferred: true,
    };
  }

  const summaryParts: string[] = [];
  if (kind === 'farm') summaryParts.push('农场');
  else if (kind === 'mine') summaryParts.push('矿区');
  else if (kind === 'public_building') summaryParts.push('公共建筑');
  else if (kind === 'protected') summaryParts.push('保护区');
  else if (kind === 'player_build') summaryParts.push('玩家建筑');

  if (noEntry) summaryParts.push('禁止进入/禁止破坏与拿取');
  else if (publicUse) summaryParts.push('允许使用/存取/放工具方块，周边禁采矿');
  else if (allowMine) summaryParts.push('允许持续采矿/深矿井');
  else if (noBreak) summaryParts.push('禁止破坏与采矿');

  const summary = summaryParts.length > 0 ? summaryParts.join(' · ') : '信息告示牌';
  const label = hasRule ? defaultLabelFromSign(kind, text) : undefined;

  return {
    hasRule,
    ...(kind !== undefined ? { kind } : {}),
    noEntry,
    noBreak,
    publicUse,
    allowMine,
    ...(label !== undefined ? { label } : {}),
    summary,
    ...(policyOverrides !== undefined ? { policyOverrides } : {}),
  };
}

export function buildObservedSign(
  raw: RawSignObservation,
  nowMs: number,
  previous?: ObservedSign,
): ObservedSign | null {
  const pos: Vec3 = {
    x: Math.floor(raw.position.x),
    y: Math.floor(raw.position.y),
    z: Math.floor(raw.position.z),
  };
  const frontLines = normalizeSignLines(raw.frontLines);
  const backLines = normalizeSignLines(raw.backLines);
  const text = combineSignText(frontLines, backLines, raw.text);
  if (text === '') return null;
  const parsed = parseSignDirective(text);
  return {
    id: signIdForPosition(pos),
    position: copyVec3(pos),
    block: raw.block !== undefined && raw.block.trim() !== '' ? raw.block.trim() : 'sign',
    frontLines,
    backLines,
    text,
    parsed,
    ...(previous?.linkedZoneId !== undefined ? { linkedZoneId: previous.linkedZoneId } : {}),
    firstSeenAt: previous?.firstSeenAt ?? nowMs,
    lastSeenAt: nowMs,
  };
}
