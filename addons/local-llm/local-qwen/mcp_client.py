import asyncio
import io
import json
import pathlib
import sys
import time

from mcp import Client, StdioServerParameters

SERVER = pathlib.Path(__file__).resolve().parent / "server.py"


async def main(argv):
    params = StdioServerParameters(command=sys.executable, args=[str(SERVER)])
    async with Client(params) as c:
        if argv[0] == "list":
            for t in (await c.list_tools()).tools:
                print(t.name, "-", (t.description or "").split("\n")[0])
            return 0
        args = json.loads(argv[1]) if len(argv) > 1 else {}
        t0 = time.monotonic()
        r = await c.call_tool(argv[0], args, read_timeout_seconds=7200)
        dt = time.monotonic() - t0
        text = "\n".join(getattr(x, "text", "") for x in r.content)
        print(f"is_error={r.is_error} wall={dt:.1f}s chars={len(text)}")
        if "--out" in argv:
            pathlib.Path(argv[argv.index("--out") + 1]).write_text(text, encoding="utf-8")
        else:
            if isinstance(sys.stdout, io.TextIOWrapper):
                sys.stdout.reconfigure(encoding="utf-8")
            print(text)
        return 1 if r.is_error else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1:])))
