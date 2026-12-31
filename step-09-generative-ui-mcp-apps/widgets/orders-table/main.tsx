import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { OrdersTable } from "./OrdersTable.tsx";

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<OrdersTable />
	</StrictMode>,
);
