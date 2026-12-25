#!/usr/bin/env node
import { runCli } from "./commands.js";

// Not process.exit, which could cut off output that is still being written.
process.exitCode = await runCli(process.argv.slice(2));
