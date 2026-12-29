// Run route handlers in memory with the project's TypeScript compiler. Server
// dependencies are supplied by the test, so no database or mailer is started.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter, RouterProvider } from "react-router";
import ts from "typescript";

const require = createRequire(import.meta.url);

export const loadRoute = (name, services) => loadModule(`routes/${name}.tsx`, services);

/** `packages` replaces npm packages by name, for a module that calls an outside service. */
export function loadModule(path, services, packages = {}) {
  function load(url) {
    const filename = fileURLToPath(url);
    // Styles and "import.meta.env" exist only in the Vite build.
    const { outputText } = ts.transpileModule(readFileSync(url, "utf8").replaceAll("import.meta.env", "({})"), {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    });
    const exports = {};
    compileFunction(outputText, ["exports", "require"], { filename })(exports, (id) => {
      if (id.endsWith(".server")) return services;
      if (id.endsWith(".css")) return {};
      if (!id.startsWith(".")) return packages[id] ?? require(id);
      const path = new URL(id + ".ts", url);
      return load(existsSync(path) ? path : new URL(id + ".tsx", url));
    });
    return exports;
  }
  return load(new URL(`../app/${path}`, import.meta.url));
}

export function renderRoute(Component, data, url) {
  const location = new URL(url, "https://lms.test");
  const router = createMemoryRouter([{ id: "test", path: location.pathname, Component }], {
    initialEntries: [location.pathname + location.search],
    hydrationData: { loaderData: { test: data } },
  });
  try {
    return renderToStaticMarkup(createElement(RouterProvider, { router }));
  } finally {
    router.dispose();
  }
}
