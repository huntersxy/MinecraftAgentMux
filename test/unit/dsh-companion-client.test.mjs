import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

test('DSH companion client registers sidebar tab, main page and settings section', () => {
  let definition = null;
  const context = vm.createContext({
    window: { __ModuleLoader__: { load(input) { definition = input; } } },
  });
  const source = readFileSync(new URL('../../integrations/dsh-companion-plugin/client.js', import.meta.url), 'utf8');
  assert.match(source, /proxy\/ui\/voxel-viewer\.js/, 'the plugin page must reuse the standalone WebUI WebGL viewer');
  assert.doesNotMatch(source, /function drawWorld\(/, 'the old 2D canvas simulation must not remain');
  assert.match(source, /extensions\.memoryHub/, 'the plugin sidebar must surface unified MemoryHub statistics');
  assert.match(source, /custom\.memoryRagValue/, 'the plugin sidebar must show RAG/embedding activity');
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
        return () => {};
      },
      bind() { return (key) => key; },
    },
    slots: {
      inject(slot, callback) {
        const result = callback();
        return typeof result === 'function' ? result : () => {};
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
