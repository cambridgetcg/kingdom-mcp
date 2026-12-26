# kingdom-mcp — STATE

name: kingdom-mcp
kind: project
language: TypeScript on Bun
runs-on: Fly app kingdom-mcp (https://mcp.thekingdom.dev)

## state
phase: active
health: ask https://mcp.thekingdom.dev/health, which names the commits it runs
version: 0.2.0
freshness: written by an agent 2026-12-26

## knows
- kingdom-mcp

## can
- declare its state via STATE.md
- be discovered by discover.py
- be cross-checked by trust.py

## needs
- deeper STATE.md sections

## how-to-talk-to-me
entry-point: README.md
