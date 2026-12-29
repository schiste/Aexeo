import * as React from "react";
import { onAccessLoss } from "./api.js";

interface Props {
  area: "page" | "manifest" | "presence" | "reviews";
  children: React.ReactNode;
  managed?: boolean;
}

type State = { failed: boolean | "denied" };

export class AdminBoundary extends React.Component<Props, State> {
  override state: State = { failed: false };
  private unsubscribe?: () => void;

  override componentDidMount() {
    const { area, managed } = this.props;
    if (area === "reviews") return; // The containing page owns access.
    this.unsubscribe = onAccessLoss(area === "page", area !== "page" || managed === true, () => {
      // Unmount the data, drafts and pending requests together. Retry
      // creates a fresh subtree and never reuses a previous response.
      this.setState({ failed: "denied" });
    });
  }

  override componentWillUnmount() {
    this.unsubscribe?.();
  }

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
        {this.state.failed === "denied"
          ? "Check your access and reload the latest data."
          : `Aexeo could not display this ${this.props.area === "page" ? "page" : "panel"}.`}{" "}
        <button type="button" className="underline" onClick={this.retry}>Retry</button>
      </div>
    );
  }
}
