import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const contract = defineRpcContract({
  folders: {
    input: z.object({ projectName: z.string().trim().min(1) }),
    output: z.array(z.string().min(1)),
  },
});

export default function plugin(bb: BbPluginApi) {
  bb.rpc.register(contract, {
    async folders({ projectName }, { experimental_signal }) {
      const [projects, manager] = await Promise.all([
        bb.sdk.projects.list({ includePersonal: true }),
        bb.sdk.plugins.callRpc({
          pluginId: "file-manager-multi-host",
          method: "getState",
          input: null,
          signal: experimental_signal,
          outputSchema: z.object({ root: z.string().min(1), primaryHostId: z.string() }),
        }),
      ]);
      // File Manager deep links always start on the primary machine.
      const folders = new Set<string>();
      for (const project of projects) {
        if (project.name !== projectName) continue;
        const source = project.sources.find(s => s.isDefault && s.type === "local_path");
        if (!source || source.hostId !== manager.primaryHostId || !isAbsolute(source.path)) continue;
        const folder = await realpath(source.path).catch(() => null);
        if (!folder) continue;
        const path = relative(manager.root, folder);
        if (!path || isAbsolute(path) || path.split(sep)[0] === "..") continue;
        folders.add(path.split(sep).join("/"));
      }
      return [...folders];
    },
  }, { experimental_discoverable: true, experimental_description: "Local project folders relative to the File Manager root." });
}
