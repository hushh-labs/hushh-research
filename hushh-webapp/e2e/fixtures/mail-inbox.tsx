/** The real Mail screen in the real shell, over a made-up private mailbox. */
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";

import "./mail-workspace";

const host = document.body.appendChild(document.createElement("div"));
createRoot(host).render(<Toaster theme={document.documentElement.classList.contains("dark") ? "dark" : "light"} position="top-center" />);
