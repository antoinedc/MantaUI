# Standalone OpenCode V1 tools

Copy the tool files rather than symlinking them, so OpenCode resolves its
`@opencode-ai/plugin` dependency from the installed config directory.

For `box_read`, `delegate`, `forge_rules_*`, `model_list`, `send_file`, and `serve_page` (including their companion tools),
run the following from the source tree or extracted box package:

```sh
bash docs/opencode-tools/install-shared-tools.sh "${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
```

This copies the V1 registrars to `tools/` and their shared modules to a sibling
directory outside tool/plugin discovery. No repository or V2 runtime is needed
after the copy. Restart the V1 OpenCode service to reload the tools. Other V1
tools still use their existing copy instructions.

Current Manta boxes install and update the V2 plugin automatically, entirely
from `docs/opencode-plugins-v2/manta`; they do not use this script.

Some tools exist only in the V2 plugin and have nothing to copy here, for example `question_withdraw` (a conversation takes down, or restores,
one of its own question cards). A box gets them with the plugin update; restart OpenCode to load it.
