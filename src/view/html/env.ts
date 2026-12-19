// What a renderer needs besides its model: the time (durations tick from timestamps) and where the profiler and this
// server are, as the browser reaches them.
export interface ViewEnv {
  now: number;
  profilerOrigin: string;
  baseUrl: string; // e.g. "http://host:4300"
}
