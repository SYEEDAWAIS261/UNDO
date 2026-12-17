import { Component } from 'react';
import { Button } from 'react-bootstrap';

export class ErrorBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  componentDidCatch(error, info) { console.error('This page failed to render', error, info.componentStack); }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="empty" style={{ minHeight: '60vh', alignContent: 'center' }}>
        <h3>This page could not be displayed</h3>
        <p>Nothing was changed. Reload the page to try again.</p>
        <Button onClick={() => window.location.reload()}>Reload page</Button>
      </div>
    );
  }
}
