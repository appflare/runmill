/**
 * The engine, with the tasks it runs. This module loads at plan time too (in
 * Bun, where `cloudflare:workers` does not exist): `runmill/alchemy` imports
 * the engine only inside the Worker.
 */
import * as Layer from "effect/Layer";
import * as RunmillAlchemy from "runmill/alchemy";
import * as Runmill from "runmill/effect";
import { approveOrder, Inventory, InventoryLive, notifyWarehouse, stockCheck } from "./tasks.ts";

export const runmill = RunmillAlchemy.engine({
  tasks: Runmill.provide([approveOrder, notifyWarehouse, stockCheck], Layer.succeed(Inventory, InventoryLive)),
});
