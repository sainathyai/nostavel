// Auth.js mounts its whole flow (OAuth callbacks, magic-link verify, sign-out)
// on this catch-all route.
// Reaches AUTH_SECRET through `@/auth`, so it is inside the boundary even
// though it names no secret itself (NOS-20).
import "server-only";
import { handlers } from "@/auth";

export const { GET, POST } = handlers;
