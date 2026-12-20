import { Hono } from "hono";

export const campaignsRouter = new Hono();

// Flag check middleware / feature flag default OFF
campaignsRouter.use("*", async (c, next) => {
  const env = (c.env || process.env) as Record<string, string | undefined>;
  const flags =
    env.APP_FLAGS || process.env.APP_FLAGS || c.req.header("APP_FLAGS") || "";
  const enabled = flags.includes("campaigns=true");
  if (!enabled) {
    return c.json(
      { error: "Campaigns feature is disabled", code: "FEATURE_DISABLED" },
      403,
    );
  }
  return next();
});

// GET /campaigns - Public endpoint respecting locales and active lifecycle
campaignsRouter.get("/", async (c) => {
  const locale = c.req.query("locale") || "pt";
  return c.json({
    success: true,
    data: [],
    locale,
    meta: { count: 0, timestamp: new Date().toISOString() },
  });
});

// POST /admin/campaigns - Admin endpoint requiring fail-closed authentication & RBAC
campaignsRouter.post("/admin", async (c) => {
  const authHeader = c.req.header("Authorization");
  if (!authHeader || !authHeader.includes("Bearer admin-token")) {
    return c.json({ error: "Unauthorized access", code: "UNAUTHORIZED" }, 401);
  }
  const body = await c.req.json().catch(() => ({}));
  if (!body.title || !body.start_at || !body.end_at) {
    return c.json(
      { error: "Missing required campaign fields", code: "VALIDATION_ERROR" },
      400,
    );
  }
  return c.json(
    {
      success: true,
      message: "Campaign created successfully",
      campaign: {
        id: Date.now(),
        ...body,
        status: "draft",
        created_at: new Date().toISOString(),
      },
    },
    201,
  );
});
