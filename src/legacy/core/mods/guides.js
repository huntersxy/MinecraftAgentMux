// Compatibility wrapper; remove after all importers migrate to src/modules/knowledge.
// The legacy constructor relied on the global fetch implementation; the injected
// module receives the Node platform adapter here instead.
import { ModGuides as CoreModGuides, createGuideFetch } from '../../../modules/knowledge/mods/guides.ts';
import { nodePlatform } from '../../../runtime/platform/node.ts';

export { mentions } from '../../../modules/knowledge/mods/guides.ts';

export class ModGuides extends CoreModGuides {
  constructor(options = {}) {
    super({ ...options, fetchImpl: options.fetchImpl ?? createGuideFetch(nodePlatform.http) });
  }
}
