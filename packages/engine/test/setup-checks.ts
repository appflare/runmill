/**
 * Setup for every test project: checks the engine runs only under test.
 *
 * A run object's in-memory run record is compared with a fresh read each
 * time it is used (see `setRunRowCheck`), so a write to the record that goes
 * around the object's own record writes fails the test that made it.
 */
import { setRunRowCheck } from "../src/index";

setRunRowCheck(true);
