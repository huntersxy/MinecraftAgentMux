/**
 * Client-side protocol compatibility helpers used by the session probe and
 * adapter hooks (recipe packet decoder/bypass), migrated from the legacy
 * mineflayer-compat module without importing legacy code.
 */
import minecraftDataImport from 'minecraft-data';
import protoDefImport from 'protodef';
import {
  asRecord,
  isObjectLike,
  isRecord,
  readProp,
  type UnknownRecord,
} from './types.ts';

const minecraftData = minecraftDataImport as unknown as (version: string) => unknown;

// Protocol 767 (Java 1.21/1.21.1) encodes three PotionContents fields.
// minecraft-data 3.120.0 also reads the later customName field, which consumes
// the following slot data or runs off the end of the packet. A named type
// replaces the switch case because minecraft-protocol merges arrays by index.
export const protocol767Packets = {
  '1.21': {
    types: {
      PotionContents767: ['container', [
        { name: 'potionId', type: ['option', 'varint'] },
        { name: 'customColor', type: ['option', 'i32'] },
        { name: 'customEffects', type: ['array', { countType: 'varint', type: 'ItemPotionEffect' }] },
      ]],
      SlotComponent: ['container', [
        {},
        { type: ['switch', { fields: { potion_contents: 'PotionContents767' } }] },
      ]],
    },
  },
};

const installs = new WeakMap<object, RecipeBypassControl>();
const recipePacketIds = new Map<string, number | null>();
const unlockPacketIds = new Map<string, number | null>();
const recipeReaders = new WeakMap<object, RecipeReader>();

interface RecipeReaderResult {
  readonly size: number;
  readonly value: unknown;
}

type RecipeReader = (buf: Buffer, offset: number) => RecipeReaderResult;

export interface RecipeBypassControl {
  setEnabled(value: boolean): void;
  readonly enabled: boolean;
  readonly skippedPackets: number;
  readonly skippedByName: { readonly declare_recipes: number; readonly unlock_recipes: number };
  readonly packetId: number | null;
  readonly packetIds: number[];
  dispose(): void;
}

function asArray(value: unknown): readonly unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function findField(fields: readonly unknown[], name: string): UnknownRecord | null {
  for (const item of fields) {
    if (isRecord(item) && item['name'] === name) return item;
  }
  return null;
}

function recipeReader(proto: unknown): RecipeReader | null {
  if (isObjectLike(proto)) {
    const cached = recipeReaders.get(proto);
    if (cached !== undefined) return cached;
  }
  const data = asRecord(minecraftData('1.21.1'));
  const protocol = asRecord(data['protocol']);
  const play = asRecord(protocol['play']);
  const toClient = asRecord(play['toClient']);
  const types = asRecord(toClient['types']);
  const schema: unknown = structuredClone(types['packet_declare_recipes']);
  const schemaArray = asArray(schema);
  const schemaFields = schemaArray !== null ? asArray(schemaArray[1]) : null;
  if (schemaFields === null) return null;
  const recipesField = findField(schemaFields, 'recipes');
  const recipeType = asArray(readProp(recipesField, 'type'));
  const arrayOptions = recipeType !== null ? recipeType[1] : undefined;
  const containerType = asArray(readProp(arrayOptions, 'type'));
  const fields = containerType !== null ? asArray(containerType[1]) : null;
  if (fields === null) return null;
  const typeField = findField(fields, 'type');
  const mapperType = asArray(readProp(typeField, 'type'));
  const mapper = mapperType !== null ? asRecord(mapperType[1]) : null;
  if (mapper === null) return null;
  const mappings = mapper['mappings'];
  if (!isRecord(mappings)) return null;
  if (
    mappings['11'] !== 'minecraft:crafting_special_banneraddpattern'
    || mappings['16'] !== 'minecraft:smelting'
  ) {
    return null;
  }
  const ids = Object.values(mappings);
  ids.splice(11, 1);
  mapper['mappings'] = Object.fromEntries(ids.entries());

  const protoDef = asRecord(protoDefImport);
  const compilerModule = asRecord(protoDef['Compiler']);
  const compilerCtor = compilerModule['ProtoDefCompiler'];
  if (typeof compilerCtor !== 'function') return null;
  const compiler = new (compilerCtor as unknown as new () => UnknownRecord)();
  const reader = asRecord(compiler['readCompiler']);
  const addNativeType = readProp(reader, 'addNativeType');
  const addTypesToCompile = readProp(reader, 'addTypesToCompile');
  const generate = readProp(reader, 'generate');
  const compile = readProp(reader, 'compile');
  if (
    typeof addNativeType !== 'function'
    || typeof addTypesToCompile !== 'function'
    || typeof generate !== 'function'
    || typeof compile !== 'function'
  ) {
    return null;
  }
  const readCtx = asRecord(readProp(proto, 'readCtx'));
  for (const key of ['string', 'Slot', 'ingredient', 'minecraft_smelting_format', 'minecraft_simple_recipe_format']) {
    const nativeType = readCtx[key];
    if (typeof nativeType !== 'function') return null;
    (addNativeType as unknown as (this: unknown, name: string, fn: unknown) => unknown)
      .call(reader, key, nativeType);
  }
  (addTypesToCompile as unknown as (this: unknown, value: unknown) => unknown)
    .call(reader, { packet_declare_recipes: schema });
  const generated = (generate as unknown as (this: unknown) => unknown).call(reader);
  const compiled = asRecord((compile as unknown as (this: unknown, input: unknown) => unknown).call(reader, generated));
  const read = compiled['packet_declare_recipes'];
  if (typeof read !== 'function') return null;
  const typedRead = read as unknown as RecipeReader;
  if (isObjectLike(proto)) recipeReaders.set(proto, typedRead);
  return typedRead;
}

export function installRecipeDecoder(client: unknown): void {
  if (readProp(client, 'version') !== '1.21.1') return;
  const id = declareRecipesPacketId(readProp(client, 'version'));
  if (id === null) return;
  let attached: unknown;
  const attach = (): void => {
    const parser = readProp(client, 'deserializer');
    const state = readProp(client, 'state');
    const proto = readProp(parser, 'proto');
    if (state !== 'play' || !isRecord(proto) || attached === parser) return;
    const read = recipeReader(proto);
    if (read === null) return;
    attached = parser;
    if (!isObjectLike(parser)) return;
    const parse = readProp(parser, 'parsePacketBuffer');
    if (typeof parse !== 'function') return;
    parser['parsePacketBuffer'] = function (this: unknown, buf: Buffer): unknown {
      if (buf[0] === id) {
        try {
          const { size, value } = read(buf, 1);
          if (size + 1 === buf.length) {
            return {
              data: { name: 'declare_recipes', params: value },
              metadata: { size: buf.length },
              buffer: buf,
              fullBuffer: buf,
            };
          }
        } catch {
          // Unknown/custom serializers fall through to normal error handling.
        }
      }
      return (parse as unknown as (this: unknown, input: Buffer) => unknown).call(this, buf);
    };
  };
  const on = readProp(client, 'on');
  const once = readProp(client, 'once');
  const off = readProp(client, 'off');
  if (typeof on !== 'function' || typeof once !== 'function' || typeof off !== 'function') return;
  (on as unknown as (this: unknown, event: string, listener: () => void) => unknown).call(client, 'state', attach);
  (once as unknown as (this: unknown, event: string, listener: () => void) => unknown)
    .call(client, 'end', () => {
      (off as unknown as (this: unknown, event: string, listener: () => void) => unknown).call(client, 'state', attach);
    });
  attach();
}

function lookupPlayClientPacketId(
  version: unknown,
  packetName: string,
  cache: Map<string, number | null>,
): number | null {
  const key = typeof version === 'string' ? version : String(version);
  if (cache.has(key)) {
    const cached = cache.get(key);
    return cached ?? null;
  }
  let id: number | null = null;
  try {
    const data = asRecord(minecraftData(key));
    const protocol = asRecord(data['protocol']);
    const play = asRecord(protocol['play']);
    const toClient = asRecord(play['toClient']);
    const types = asRecord(toClient['types']);
    const packet = asArray(types['packet']);
    const packetFields = packet !== null ? asArray(packet[1]) : null;
    const firstField = packetFields !== null ? packetFields[0] : undefined;
    const type = asArray(readProp(firstField, 'type'));
    const mapper = type !== null ? asRecord(type[1]) : null;
    const mappings = mapper !== null ? mapper['mappings'] : undefined;
    if (isRecord(mappings)) {
      for (const [mappingKey, name] of Object.entries(mappings)) {
        if (name === packetName) {
          const numeric = Number(mappingKey);
          if (Number.isInteger(numeric) && numeric >= 0 && numeric < 128) id = numeric;
          break;
        }
      }
    }
  } catch {
    id = null;
  }
  cache.set(key, id);
  return id;
}

/** Resolve the play clientbound `declare_recipes` packet id for a version (or null). */
export function declareRecipesPacketId(version: unknown): number | null {
  return lookupPlayClientPacketId(version, 'declare_recipes', recipePacketIds);
}

/** Resolve the play clientbound `unlock_recipes` packet id for a version (or null). */
export function unlockRecipesPacketId(version: unknown): number | null {
  return lookupPlayClientPacketId(version, 'unlock_recipes', unlockPacketIds);
}

export function installRecipePacketBypass(
  client: unknown,
  { enabled = true, dropUnlockRecipes = true }: { enabled?: boolean; dropUnlockRecipes?: boolean } = {},
): RecipeBypassControl {
  if (!isObjectLike(client)) throw new TypeError('client must be an object');
  const existing = installs.get(client);
  if (existing !== undefined) {
    existing.setEnabled(enabled);
    return existing;
  }
  const parsers = new Map<UnknownRecord, {
    original: (this: unknown, chunk: unknown, encoding: unknown, callback: () => void) => unknown;
    transform: (this: unknown, chunk: unknown, encoding: unknown, callback: () => void) => unknown;
  }>();
  let active = enabled;
  let disposed = false;
  let skippedPackets = 0;
  const skippedByName = { declare_recipes: 0, unlock_recipes: 0 };

  const attach = (): void => {
    if (disposed || readProp(client, 'state') !== 'play') return;
    const version = readProp(client, 'version');
    const decId = declareRecipesPacketId(version);
    const unlId = dropUnlockRecipes ? unlockRecipesPacketId(version) : null;
    if (decId === null && unlId === null) return;
    const parser = readProp(client, 'deserializer');
    if (!isObjectLike(parser)) throw new Error('Unsupported Minecraft packet parser');
    const original = readProp(parser, '_transform');
    if (typeof original !== 'function') throw new Error('Unsupported Minecraft packet parser');
    if (parsers.has(parser)) return;
    const originalTransform = original as unknown as (this: unknown, chunk: unknown, encoding: unknown, callback: () => void) => unknown;
    const transform = function (this: unknown, chunk: unknown, encoding: unknown, callback: () => void): unknown {
      if (active && readProp(client, 'state') === 'play' && Buffer.isBuffer(chunk) && chunk.length > 0) {
        const firstByte = chunk[0];
        if (decId !== null && firstByte === decId) {
          skippedPackets += 1;
          skippedByName.declare_recipes += 1;
          callback();
          return undefined;
        }
        if (unlId !== null && firstByte === unlId) {
          skippedPackets += 1;
          skippedByName.unlock_recipes += 1;
          callback();
          return undefined;
        }
      }
      return originalTransform.call(this, chunk, encoding, callback);
    };
    parsers.set(parser, { original: originalTransform, transform });
    parser['_transform'] = transform;
  };

  const callOptional = (event: string, listener: (...args: unknown[]) => void): void => {
    const fn = readProp(client, 'off');
    if (typeof fn === 'function') {
      (fn as unknown as (this: unknown, eventName: string, cb: (...args: unknown[]) => void) => unknown)
        .call(client, event, listener);
    }
  };

  const control: RecipeBypassControl = {
    setEnabled(value: boolean): void {
      active = value;
    },
    get enabled(): boolean {
      return active && !disposed;
    },
    get skippedPackets(): number {
      return skippedPackets;
    },
    get skippedByName(): { readonly declare_recipes: number; readonly unlock_recipes: number } {
      return { ...skippedByName };
    },
    get packetId(): number | null {
      return declareRecipesPacketId(readProp(client, 'version'));
    },
    get packetIds(): number[] {
      const ids: number[] = [];
      const declared = declareRecipesPacketId(readProp(client, 'version'));
      const unlock = dropUnlockRecipes ? unlockRecipesPacketId(readProp(client, 'version')) : null;
      if (declared !== null) ids.push(declared);
      if (unlock !== null) ids.push(unlock);
      return ids;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      callOptional('state', attach);
      callOptional('end', () => {
        control.dispose();
      });
      for (const [parser, { original, transform }] of parsers) {
        if (parser['_transform'] === transform) parser['_transform'] = original;
      }
      parsers.clear();
      installs.delete(client);
    },
  };

  const on = readProp(client, 'on');
  const once = readProp(client, 'once');
  if (typeof on !== 'function' || typeof once !== 'function') {
    throw new TypeError('client must expose on()/once()');
  }
  (on as unknown as (this: unknown, event: string, listener: () => void) => unknown).call(client, 'state', attach);
  (once as unknown as (this: unknown, event: string, listener: () => void) => unknown)
    .call(client, 'end', () => {
      control.dispose();
    });
  installs.set(client, control);
  attach();
  return control;
}
