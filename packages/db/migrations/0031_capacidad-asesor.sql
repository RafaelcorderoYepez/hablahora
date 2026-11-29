-- Capacidad por profesional: el rubro "Automotora" crea a sus asesores con capacity_max 4 (una visita o una
-- prueba de manejo suele ser de una pareja o una familia). Solo cambia el dato del rubro: los negocios que ya
-- existen no se tocan (cada uno lo ajusta en Equipo). Mismo camino que 0030: la tabla es del rol que migra.
UPDATE business_types
   SET defaults = defaults || '{"staffCapacityMax": 4}'::jsonb
 WHERE key = 'automotora';
