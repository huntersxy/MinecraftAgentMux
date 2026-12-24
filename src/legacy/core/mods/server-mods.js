// Compatibility wrapper for the legacy `new ServerMods(agent)` construction.
// The injected core owns all behaviour; this wrapper only supplies the Node
// platform ports and derives the current scope/version from the legacy object.
import { ServerMods as CoreServerMods } from '../../../modules/knowledge/mods/server-mods.ts';
import { nodePlatform } from '../../../runtime/platform/node.ts';
import { scopeFromAgent } from '../memory/scope.js';

export { parseModFacts } from '../../../modules/knowledge/mods/server-mods.ts';

function nodePorts() {
  return {
    files: nodePlatform.files,
    ids: nodePlatform.ids,
    clock: nodePlatform.clock,
    http: nodePlatform.http,
  };
}

export class ServerMods {
  constructor(agent) {
    this.agent = agent;
    this.core = new CoreServerMods({
      ports: nodePorts(),
      stateDir: agent.config.stateDir,
      currentScope: () => (agent.session?.host ? scopeFromAgent(agent).serverKey : null),
      currentVersion: () => agent.session?.version ?? null,
      logger: agent.logger ?? null,
      extraGuides: agent.config.modGuides ?? [],
    });
  }

  get file() { return this.core.file; }
  get rows() { return this.core.rows; }
  set rows(value) { this.core.rows = value; }
  get guides() { return this.core.guides; }
  set guides(value) { this.core.guides = value; }
  get installed() { return this.core.installed; }
  set installed(value) { this.core.installed = value; }
  get complete() { return this.core.complete; }
  set complete(value) { this.core.complete = value; }
  get hash() { return this.core.hash; }
  set hash(value) { this.core.hash = value; }
  get guidesTruncated() { return this.core.guidesTruncated; }
  set guidesTruncated(value) { this.core.guidesTruncated = value; }
  get boundServer() { return this.core.boundServer; }
  set boundServer(value) { this.core.boundServer = value; }

  server() { return this.core.server(); }

  unbind() {
    this.core.unbind();
  }

  bind(backend, ping = {}) {
    this.core.bind(backend, ping);
    // Older callers (harvest helpers, navigator) read `backend.serverMods` and
    // expect the same wrapper instance that lives on the agent.
    if (backend && (typeof backend === 'object' || typeof backend === 'function')) backend.serverMods = this;
  }

  remember(args, source = 'manual') {
    return this.core.remember(args, source);
  }

  observe(text, source) {
    this.core.observe(text, source);
  }

  facts() {
    return this.core.facts();
  }

  harvestHelper(block) {
    return this.core.harvestHelper(block);
  }

  helpers() {
    return this.core.helpers();
  }

  summary() {
    return this.core.summary();
  }

  handle(args = {}) {
    return this.core.handle(args);
  }

  hints(query) {
    return this.core.hints(query);
  }
}
