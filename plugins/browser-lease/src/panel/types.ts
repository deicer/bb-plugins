/** Result types the panel renders, derived from the backend contract. */
import type { PluginRpcResult } from "@get-bb/plugin-sdk/app";
import type { BrowserLeaseRpcContract } from "../rpc";

export type LeaseStatusPayload = PluginRpcResult<
  BrowserLeaseRpcContract["getStatus"]
>;
export type HostsPayload = PluginRpcResult<BrowserLeaseRpcContract["getHosts"]>;
export type LeaseState = LeaseStatusPayload["state"];
