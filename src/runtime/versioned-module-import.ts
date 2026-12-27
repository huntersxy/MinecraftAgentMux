import { registerHooks } from 'node:module';

export interface VersionedModuleImporter {
  importModule<T>(url: string | URL): Promise<T>;
  close(): void;
}

/** Imports a fresh in-repository ESM dependency graph under one cache key. */
export function createVersionedModuleImporter(): VersionedModuleImporter {
  const token = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const sourceRoot = new URL('../', import.meta.url).href;
  // Error classes cross the boundary between the stable transport and the new runtime.
  const sharedErrors = new URL('../shared/errors.ts', import.meta.url).href;
  const marker = 'mcagent-hot';
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      const parentURL = context.parentURL;
      if (!parentURL?.startsWith('file:')) return resolved;
      const parent = new URL(parentURL);
      if (parent.searchParams.get(marker) !== token || !resolved.url.startsWith(sourceRoot)
        || resolved.url === sharedErrors) return resolved;
      const url = new URL(resolved.url);
      url.searchParams.set(marker, token);
      return { ...resolved, url: url.href };
    },
  });

  return {
    async importModule<T>(url: string | URL): Promise<T> {
      const versioned = new URL(url);
      versioned.searchParams.set(marker, token);
      return await import(versioned.href) as T;
    },
    close(): void {
      hooks.deregister();
    },
  };
}
