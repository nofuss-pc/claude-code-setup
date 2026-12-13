# Local-LLM add-on

A local model for cheap, private chores: summaries of files by path, extraction, first drafts. `local-qwen/server.py` is an MCP server (tools `qwen_summarize_file`, `qwen_extract`, `qwen_ask`, `qwen_health`) that talks to llama.cpp's `llama-server` on `127.0.0.1:8080`, or to LM Studio if it already has a model loaded. It starts the server on first use with `start-llama.ps1` and an idle watchdog (`idle-stop.ps1`) stops it after 30 minutes.

`setup.ps1 -AddOns local-llm` copies this folder to `~/.claude/addons/local-llm` and adds a "Delegating to a local model" block to your CLAUDE.md. It registers nothing.

Needs: Windows, an NVIDIA GPU with enough memory for the model, Python 3.11 or later with `httpx` and `mcp`, a `llama-server` build and a GGUF model.

## Set up
1. Put a llama.cpp build in `~/llama.cpp/<build>-<cuda>/bin/llama-server.exe` and the models in `~/models`, or pass `-LlamaDir` and `-ModelsDir`.
2. The two profiles in `start-llama.ps1` (`inkling`, `qwen`) are examples for a two-GPU machine: the context size, batch, tensor split (`-TS`), build tag and model file names are the parts to change for yours. `start-llama.ps1 -DryRun` prints the command it would run; `-ModelFile` runs any GGUF without a profile.
3. `check-gpu.ps1` shows memory and load per GPU before you start.
4. Register `local-qwen/server.py` as an MCP server (`python <path>\server.py`). Optional environment: `QWEN_BASE_URL`, `QWEN_MODEL`, `QWEN_CHARS_PER_TOKEN`.
5. `python local-qwen/server.py --selftest` checks it without a model.

## Limits
- One request at a time; a long file is chunked and takes minutes.
- Its output is unverified: spot-check counts, quotes and times, and never use it for code review or security decisions.
- It has no clock or web access.

## Remove
Unregister the MCP server, stop `llama-server`, and delete the folder (or `setup.ps1 -Rollback <backup>`).
