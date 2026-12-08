import { installEngineHooks, stripRunnerPreloadFromNodeOptions } from "./engine-hooks.mjs";

// Strip our preload flag immediately so commands/tools run by the subagent never inherit it.
const cleaned = stripRunnerPreloadFromNodeOptions(process.env.NODE_OPTIONS);
if (cleaned === undefined) delete process.env.NODE_OPTIONS;
else process.env.NODE_OPTIONS = cleaned;

installEngineHooks();
