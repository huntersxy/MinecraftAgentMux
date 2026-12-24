// Compatibility wrapper; remove after all importers migrate to src/modules/knowledge.
// Keeps the legacy signatures and injects the Node platform ports by default.
import {
  fetchModdedRegistry as fetchModdedRegistryCore,
  serverModInfo,
  applyModdedRegistry,
} from '../../modules/knowledge/mods/modded-registry.ts';
import { nodePlatform } from '../../runtime/platform/node.ts';

export { serverModInfo, applyModdedRegistry };

export function fetchModdedRegistry(options = {}) {
  return fetchModdedRegistryCore({
    ...options,
    deps: {
      http: nodePlatform.http,
      files: nodePlatform.files,
      clock: nodePlatform.clock,
      ids: nodePlatform.ids,
      ...(options.deps ?? {}),
    },
  });
}
