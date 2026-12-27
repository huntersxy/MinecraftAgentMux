# Companion Affect Layer

The companion runtime now carries a small, persistent affect state inspired by Promaid's event-driven PAD layer. It stays independent from favorability, combat decisions, and worker task state.

## State

- valence is a signed mood value in [-1, 1].
- arousal, dominance, intimacy, conflict, longing, hurtDebt, and repairDebt are normalized to [0, 1].
- hurtDebt records recent hardship. repairDebt records harm attributed to the configured owner, so the two do not get conflated in dialogue.
- lastEvents throttles each event class independently for 30 seconds.

The state is optional when loading older companion records and is written under affect in the existing companion store. A missing or malformed value falls back to the documented baseline.

## Event mapping

The controller updates affect before routing a game event. Owner chat is classified into message, question, praise, or apology using the existing owner identity. Damage events distinguish the configured owner, another named source, and environmental damage. Explicit owner_feed and owner_praise events are accepted for adapters that already know the interaction type.

Only the event class is stored. The engine applies the same cooldown to repeated events of that class, which prevents polling or damage ticks from inflating a state indefinitely.

## Context projection

Chat, Worker, and Plugin context packets include one affect item when the packet budget has room. The item contains a compact snapshot and a style hint. Reflex packets keep their existing fallback behavior when a broker packet has already filled its item budget.

After a quiet period, idle_opportunity allows the state to approach a neutral baseline. This recovery changes one step at a time and preserves longing as a slow relationship signal.

This layer uses only the companion module's injected clock and store. It does not import Minecraft backends, Node APIs, or Promaid assets.
