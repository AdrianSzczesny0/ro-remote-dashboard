import { createClient, SupabaseClient } from "@supabase/supabase-js";

const url = import.meta.env.VITE_SUPABASE_URL || "";
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || "";

export const configured = Boolean(url && key);

export const supabase: SupabaseClient = createClient(url || "https://example.supabase.co", key || "public-placeholder", {
  auth: { persistSession: true, autoRefreshToken: true },
});

export const deviceName = import.meta.env.VITE_DEVICE_NAME || "RO Companion";
