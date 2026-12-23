# pstack model configuration for OMP. One line per role. Delete a line to fall back to the skill default, mapped by ~/.omp/pstack/ADAPTER.md.
# Values are exact OMP selectors `provider/id:effort`. Each `cliproxy/` model must also be a `modelRoles` value in ~/.omp/agent/config.yml, or per-call selection rejects it.
# Gemini rides the hub as `cliproxy/agy/gemini-4-<family>` (the unmodified agy via the hub's native agy-host executor); its grant is `pstack_gemini`.
# `inherit-parent` or `auto` as a value: omit `model`; the role runs on this machine's `task` model (DeepSeek). Alias entries in a panel list still count toward its fan-out.
# Claude Opus is left out on purpose: the Claude subscription's limit is too small for automatic use.
# Fable 5.2 is left out of the panels: Anthropic requires usage credits for it on the hub's subscriptions. Add `cliproxy/claude-fable-5-2:high` back once it answers.
# defaults: 3
# budget: large (xhigh)
feature, refactoring: auto
bug-fix: auto
perf-issue: auto
hillclimb: auto
judgment and prose: cliproxy/agy/gemini-4-hydrogen:xhigh
arena runners: cliproxy/agy/gemini-4-hydrogen:xhigh, cliproxy/deepseek/deepseek-v4-pro:high
arena cross-judge pool: cliproxy/agy/gemini-4-hydrogen:xhigh, cliproxy/deepseek/deepseek-v4-pro:high
swarm workers: auto
interrogate reviewers: cliproxy/agy/gemini-4-hydrogen:xhigh, cliproxy/deepseek/deepseek-v4-pro:high
