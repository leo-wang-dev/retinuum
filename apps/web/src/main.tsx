import { createRoot } from "react-dom/client";
import { App, boot } from "./App.tsx";
import "./index.css";

await boot();
createRoot(document.getElementById("root")!).render(<App />);
