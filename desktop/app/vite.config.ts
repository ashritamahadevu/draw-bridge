import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  build: { outDir: "build/renderer", emptyOutDir: true },
  // The scenario switcher stays off. Demo scripts can still load sample data directly.
  define: { __DRAWBRIDGE_DEMO_SCENARIOS__: JSON.stringify(false) },
});
