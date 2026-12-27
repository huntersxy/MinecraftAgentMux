/**
 * Companion module public API (single entry point).
 *
 * Chat + Worker dual-layer control extracted from the legacy companion
 * controller: audience-aware event routing, non-destructive Directive Mailbox,
 * strict Worker report attribution, audience-scoped ContextPacket attachment,
 * injectable stream frames and an injected Worker lifecycle protocol. No game
 * backend/session object, no Node built-ins and no legacy control-tool binding
 * live in this module.
 */
export * from './types.ts';
export * from './ports.ts';
export * from './router.ts';
export * from './directives.ts';
export * from './reports.ts';
export * from './controller.ts';
export * from './affect.ts';
