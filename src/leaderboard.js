// SECURITY (audit S-H2): API base URL comes from the shared config module
// (VITE_API_URL in production, localhost fallback in development) instead of
// a hardcoded URL that fingerprinted visitors and leaked system data.
import { API_BASE_URL } from "./core/config.js";

const DEBUG_LEADERBOARD = false;

async function populateLeaderboard() {
  try {
    const response = await fetch(`${API_BASE_URL}/leaderboard`);
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }
    const data = await response.json();
    const tableBody = document.querySelector("#leaderboard-table tbody");

    if (!tableBody) return;

    if (DEBUG_LEADERBOARD) {
      console.log("[Leaderboard][client] Loaded entries:", data);
    }

    data.forEach((entry) => {
      const row = document.createElement("tr");

      // Backend returns flat columns (gpu, cpuCores, etc.), not nested system object.
      const gpu = entry.gpu || "Unknown GPU";
      const cpu = (entry.cpuCores != null ? entry.cpuCores : "?") + " Cores";
      const score = typeof entry.score === "number" ? entry.score : 0;

      // SECURITY (stored XSS fix): build cells with createElement +
      // textContent instead of innerHTML interpolation. All values
      // originating from the API (rank, name, score, gpu, date) are
      // rendered as plain text and can never be parsed as markup.
      const cells = [entry.rank, entry.name, score, `${gpu} / ${cpu}`, entry.date];
      cells.forEach((value) => {
        const cell = document.createElement("td");
        cell.textContent = value == null ? "" : String(value);
        row.appendChild(cell);
      });
      tableBody.appendChild(row);
    });
  } catch (error) {
    console.error("Could not load leaderboard data:", error);
    const tableBody = document.querySelector("#leaderboard-table tbody");
    if (tableBody) {
      const row = document.createElement("tr");
      // SECURITY: textContent instead of innerHTML even for static strings.
      const cell = document.createElement("td");
      cell.setAttribute("colspan", "5");
      cell.textContent = "Could not load leaderboard data. Please try again later.";
      row.appendChild(cell);
      tableBody.appendChild(row);
    }
  }
}

document.addEventListener("DOMContentLoaded", populateLeaderboard);
