// Lo que falta por surtir de un renglon de receta (alias mpi). No cuentan las ventas
// canceladas ni las piezas con devolucion aprobada.
const PENDING_QUANTITY_SQL = `(mpi.quantity - COALESCE((
  SELECT SUM(link.quantity_dispensed - COALESCE((
    SELECT SUM(ri.quantity_returned)
    FROM return_items ri
    INNER JOIN returns r ON r.id = ri.return_id AND r.status = 'approved'
    WHERE ri.sale_item_id = link.sale_item_id
  ), 0))
  FROM sale_prescription_item_links link
  INNER JOIN sale_items si ON si.id = link.sale_item_id
  INNER JOIN sales s ON s.id = si.sale_id
  WHERE link.prescription_item_id = mpi.id AND COALESCE(s.status, 'completed') <> 'cancelled'
), 0))`;

module.exports = { PENDING_QUANTITY_SQL };
