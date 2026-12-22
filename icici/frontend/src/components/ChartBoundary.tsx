import { Component, type ReactNode } from 'react';

/** A failure inside the index chart hides only the chart; the rest of the trading page keeps rendering. */
export default class ChartBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(err: unknown) { console.error('[IndexChart] render failed:', err); }
  render() { return this.state.failed ? null : this.props.children; }
}
