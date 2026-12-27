export function formatBytes(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "-";
  let bytes = Number(value);
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let index = 0;
  while (Math.abs(bytes) >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index += 1;
  }
  return `${index === 0 ? Math.round(bytes) : bytes.toFixed(bytes >= 100 ? 0 : bytes >= 10 ? 1 : 2)} ${units[index]}`;
}

export function formatUptime(milliseconds) {
  if (milliseconds === null || milliseconds === undefined) return "-";
  let seconds = Math.max(0, Math.floor(Number(milliseconds) / 1000));
  const days = Math.floor(seconds / 86400);
  seconds %= 86400;
  const hours = Math.floor(seconds / 3600);
  seconds %= 3600;
  const minutes = Math.floor(seconds / 60);
  seconds %= 60;
  const chunks = [];
  if (days) chunks.push(`${days}d`);
  if (hours || days) chunks.push(`${hours}h`);
  if (minutes || hours || days) chunks.push(`${minutes}m`);
  chunks.push(`${seconds}s`);
  return chunks.join(" ");
}

export function formatTime(value) {
  if (value === null || value === undefined || value === "") return "-";
  if (typeof value === "number") {
    const milliseconds = value < 1e12 ? value * 1000 : value;
    return new Date(milliseconds).toLocaleString("zh-CN", { hour12: false });
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function formatTable(headers, rows) {
  const stringRows = rows.map((row) => row.map((value) => (value === null || value === undefined ? "-" : String(value))));
  const widths = headers.map((header, index) => Math.max(String(header).length, ...stringRows.map((row) => row[index].length)));
  const renderRow = (row) => row.map((value, index) => value.padEnd(widths[index])).join("  ").trimEnd();
  const lines = [renderRow(headers), widths.map((width) => "-".repeat(width)).join("  ")];
  for (const row of stringRows) lines.push(renderRow(row));
  return lines.join("\n");
}

export function truncate(value, length = 80) {
  const text = String(value ?? "");
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

export function printJson(value, write = console.log) {
  write(JSON.stringify(value, null, 2));
}
