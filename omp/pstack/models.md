# pstack model configuration for OMP. One line per role. Delete a line to fall back to the skill default, mapped by ~/.omp/pstack/ADAPTER.md.
# Values are exact OMP selectors `provider/id:effort`. Each `cliproxy/` model must also be a `modelRoles` value in ~/.omp/agent/config.yml, or per-call selection rejects it.
# Gemini also rides the hub: the hub's `cliproxy/gemini-4-<family>` entries run the host's agy, so the lane below needs no separate grant beyond `pstack_gemini`.
# `inherit-parent` or `auto` as a value: the role runs on the parent model (omit `model` and `agent`). Alias entries in a panel list still count toward its fan-out.
# Fable 5.2 is left out of the panels: Anthropic requires usage credits for it on the hub's subscriptions. Add `cliproxy/claude-fable-5-2:high` back once it answers.
# defaults: 3
# budget: large (xhigh)
feature, refactoring: cliproxy/claude-opus-5-5:xhigh
bug-fix: cliproxy/claude-opus-5-5:xhigh
perf-issue: cliproxy/claude-opus-5-5:xhigh
hillclimb: cliproxy/claude-opus-5-5:xhigh
judgment and prose: cliproxy/claude-opus-5-5:xhigh
arena runners: cliproxy/claude-opus-5-5:high, cliproxy/gemini-4-hydrogen:xhigh, cliproxy/deepseek/deepseek-v4-pro:high
arena cross-judge pool: cliproxy/claude-opus-5-5:high, cliproxy/gemini-4-hydrogen:xhigh, cliproxy/deepseek/deepseek-v4-pro:high
swarm workers: cliproxy/claude-opus-5-5:high
interrogate reviewers: cliproxy/claude-opus-5-5:high, cliproxy/gemini-4-hydrogen:xhigh, cliproxy/deepseek/deepseek-v4-pro:high
