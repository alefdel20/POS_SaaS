import { Component, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  // Al cambiar (p. ej. la ruta) se vuelve a intentar mostrar el contenido.
  resetKey?: string;
}

export class ErrorBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(previous: Props) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;

    return (
      <div className="screen-center">
        <div className="panel" role="alert">
          <h2>Algo falló en esta pantalla</h2>
          <p className="muted">Recarga para continuar. Si estabas cobrando, revisa el historial antes de repetir la venta.</p>
          <div className="inline-actions">
            <button className="button" onClick={() => window.location.reload()} type="button">Recargar</button>
          </div>
        </div>
      </div>
    );
  }
}
