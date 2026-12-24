import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

test('DSH companion client registers sidebar tab, main page and settings section and only uses the layer APIs', () => {
  let definition = null;
  const context = vm.createContext({
    window: { __ModuleLoader__: { load(input) { definition = input; } } },
  });
  const source = readFileSync(new URL('../../integrations/dsh-companion-plugin/client.js', import.meta.url), 'utf8');

  // The page consumes the new layer/context/preset/map APIs through the owner proxy.
  assert.match(source, /\/api\/layers\/status/);
  assert.match(source, /\/api\/context\/pack\?audience=plugin/);
  assert.match(source, /\/api\/layers\/directives\?audience=plugin/);
  assert.match(source, /\/api\/presets/);
  assert.match(source, /\/api\/map\/health/);
  assert.match(source, /\/api\/map\/scene/);
  assert.match(source, /\/proxy\/ui\/index\.html\?embed=1/, 'the map tab embeds the shared map page');
  assert.doesNotMatch(source, /\/api\/companion\//, 'no legacy companion API calls');
  assert.doesNotMatch(source, /mc_companion|mc_assist|mc_lua|mc_script|mc_memory|mc_idle/, 'no legacy tool names in the page');
  assert.doesNotMatch(source, /\/api\/dashboard|\/api\/events\?|\/api\/world\/view|\/api\/custom-tools/, 'no legacy WebUI endpoints');

  vm.runInContext(source, context, { filename: 'client.js' });
  assert.ok(definition);
  assert.equal(definition.id, '@mc-agent/dsh-companion');
  assert.equal(typeof definition.factory, 'function');

  const fakeReact = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}]; },
    useEffect() {},
    useMemo(fn) { return fn(); },
    useRef(value) { return { current: value }; },
    useCallback(fn) { return fn; },
  };
  const plugin = definition.factory((id) => {
    if (id === 'react') return fakeReact;
    throw new Error(`unexpected client module ${id}`);
  });
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale', 'layout']);
  const registrations = [];
  const effects = [];
  const fakeCtx = {
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === 'function') effects.push(disposer);
      return () => {};
    },
    locale: {
      register(ns, dicts) {
        assert.equal(ns, 'mcCompanion');
        assert.ok(dicts.en['page.title']);
        assert.ok(dicts.zh['page.title']);
        assert.ok(dicts.en['layer.title']);
        assert.ok(dicts.zh['context.title']);
        return () => {};
      },
      bind() { return (key) => key; },
    },
    slots: {
      inject(slot, callback) {
        return callback();
      },
      register(options, component) {
        registrations.push({ options, component });
        return () => {};
      },
    },
  };
  plugin.apply(fakeCtx);
  const sidebar = registrations.find((entry) => entry.options.name === 'sidebar.panellist');
  const main = registrations.find((entry) => entry.options.name === 'main');
  const settings = registrations.find((entry) => entry.options.name === 'settings.section');
  assert.equal(sidebar.options.id, 'mc-companion');
  assert.equal(sidebar.options.order, 5);
  assert.equal(typeof sidebar.component, 'function');
  assert.equal(main.options.key, 'mc-companion');
  assert.equal(typeof main.component, 'function');
  assert.equal(settings.options.id, 'mc-companion');
  assert.equal(typeof settings.component, 'function');
  const icon = sidebar.component({ size: 16 });
  assert.equal(icon.type, 'svg');
  assert.equal(icon.props.width, 16);
  for (const disposer of effects) disposer();
});
