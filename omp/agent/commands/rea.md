---
description: Turn on the REA reverse-engineering tools and use them for this request
---
REA is off by default because its tool list is large. Turn it on for this request:

1. Run `o2ctl mcp mount rea` in bash and wait until it reports connected.
2. Read `skill://reverse-engineer-anything`, then do the request below with the REA tools.
3. When the work is finished, close any open REA target and run `o2ctl mcp unmount rea`.

If there is no request below, only do step 1 and ask what to look at.

$@
