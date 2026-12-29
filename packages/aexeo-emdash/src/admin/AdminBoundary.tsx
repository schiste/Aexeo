import * as React from "react";

interface Props {
  area: "page" | "manifest" | "presence" | "reviews";
  children: React.ReactNode;
}

export class AdminBoundary extends React.Component<Props, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(_error: unknown) {
    return { failed: true };
  }

  override componentDidCatch(_error: unknown) {
    // Error messages and component stacks may contain unpublished CMS data.
    console.error("aexeo.admin_render_failed", { area: this.props.area });
  }

  retry = () => this.setState({ failed: false });

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="rounded border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-700">
        Aexeo could not display this {this.props.area === "page" ? "page" : "panel"}.{" "}
        <button type="button" className="underline" onClick={this.retry}>Retry</button>
      </div>
    );
  }
}
