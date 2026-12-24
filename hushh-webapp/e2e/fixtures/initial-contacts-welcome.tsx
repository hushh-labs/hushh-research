import React from "react";
import { createRoot } from "react-dom/client";
import { InitialContactsWelcome } from "../../components/onboarding/initial-contacts-welcome";
import { Toaster } from "../../components/ui/sonner";
createRoot(document.getElementById("root")!).render(<><InitialContactsWelcome /><Toaster /></>);
