import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { mountProjectMenu } from "./menu";

export default definePluginApp(app => {
  app.contentScripts.register({ id: "open-project-folder", mount: mountProjectMenu });
});
