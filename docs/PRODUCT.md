# MX FinanCore — PRODUCT

Estado: especificación funcional inicial para revisión | Versión: 0.1 | Idioma: es-MX

## 1. Propósito y propuesta de valor
MX FinanCore es un ecosistema de captación, educación y asesoría financiera en México. Ayuda a las personas a **iniciar o mejorar** su camino financiero mediante orientación preliminar y, cuando lo solicitan, una asesoría profesional para diseñar una estrategia personalizada y evaluar productos viables (retiro, ahorro/inversión y protección). **No es un servicio de reparación, consolidación o negociación de deudas**. Tener créditos aporta contexto, no descalifica.

Dos experiencias: **Personal/Aprende (B2C)** y **Advisor (B2B)**. FinanCore orienta y conecta; el asesor realiza el diagnóstico profundo y decide si recomendar algún producto. El modelo comercial a validar es suscripción por asesor; $799 MXN/mes es una hipótesis, no un precio aprobado ni ingreso garantizado.

## 2. Usuarios
- Visitante: explora cuestionario, resultado preliminar, precalificación y muestra educativa sin cuenta.
- Usuario registrado: accede a Aprende completo, asistente guiado, progreso y solicitud de asesoría.
- Asesor: recibe solicitudes consentidas, gestiona prospectos, actividades, citas y seguimiento.
- Administrador: habilita asesores y configura asignación inicial; no accede libremente a perfiles financieros.

## 3. Recorrido aprobado
1. Acceso desde campaña, sitio público o enlace propio de un asesor (conservar atribución).
2. Cuestionario inicial: nueve **casillas** en tres secciones, con los textos aprobados abajo. Las casillas sin marcar NO significan respuesta negativa.
3. Esquema híbrido: avance mientras responde; botón «Descubrir mi resultado» muestra un panel (no modal invasivo), semáforo sin porcentaje y hasta tres observaciones educativas. Reglas exactas del semáforo todavía requieren cierre; no presentar puntuación de solvencia o aptitud.
4. Precalificación: cuatro preguntas, sin montos ni ingresos, y sin preguntas adaptativas adicionales.
5. Pantalla de transición: «Seguir aprendiendo» o «Diseñar mi estrategia financiera». La opción recomendada depende de disposición y plazo; **ambas rutas siguen disponibles**.
6. Muestra educativa pública; registro gratuito (Google o correo) para Aprende completo, asistente guiado y solicitud de asesoría. Mantener respuestas durante el registro, con aviso claro.
7. Al solicitar asesoría: consentimiento específico para compartir datos con el asesor asignado, creación de solicitud y folio. Asesor de origen si aplica; en acceso público, asesor piloto activo. Evitar duplicados.
8. Reserva directa de un horario realmente disponible del asesor, sin mostrar eventos privados. WhatsApp o correo como canal preferido para **bienvenida humana**, no como requisito para reservar.
9. Correo automático de confirmación, recordatorios (propuesta: 24 y 3 horas antes), confirmación expresa del cliente, cancelación/reprogramación y registro del resultado en Advisor.
10. Aprende permite retomar el progreso y actualizar disposición/plazo sin repetir cuestionarios. El registro no implica consentimiento de marketing.

## 4. Cuestionario inicial: texto aprobado
### Sección 1: ¿Cómo cuidas y haces crecer tu dinero?
Selección múltiple:
- Guardo dinero en una cuenta bancaria. Ejemplos: BBVA, Banamex, HSBC o Santander. Etiqueta: «Mi dinero disponible».
- Ahorro o invierto mediante aplicaciones financieras. Ejemplos: Nu, Klar, Stori o Mercado Pago. Etiqueta: «Ahorro digital».
- Tengo inversiones en CETES, fondos o bolsa. Ejemplos: CETESdirecto, GBM, fondos de inversión, acciones o ETFs. Etiqueta: «Mis inversiones».

### Sección 2: ¿Qué tan protegido está tu futuro?
Orden aprobado; casillas, no cambiar a radios:
- ¿Ya tienes un plan para vivir tranquilo cuando dejes de trabajar? Etiqueta: «Retiro tranquilo».
- Si algo te impidiera trabajar, ¿tú y tu familia estarían protegidos económicamente? Etiqueta: «Protección familiar».
- ¿Tienes inversiones que te ayudan a ahorrar impuestos? Etiqueta: «Ahorro fiscal».

### Sección 3: ¿Qué tanto afectan tus deudas a tu tranquilidad?
- ¿Estás pagando un crédito por tu casa? Etiqueta: «Mi hogar».
- ¿Actualmente estás pagando un auto a crédito? Etiqueta: «Mi movilidad».
- ¿Sientes que cada mes te cuesta más terminar de pagar tu tarjeta de crédito? Etiqueta: «Control de mi tarjeta».

## 5. Precalificación: cuatro preguntas
1. **¿Qué te gustaría lograr con tu dinero?** Multiselección: «Preparar o mejorar mi retiro»; «Proteger a mi familia»; «Comenzar o mejorar mis inversiones»; «Conocer mis opciones».
2. **¿Estás listo para dar el siguiente paso y mejorar tu futuro financiero?** Una opción: «Sí, estoy listo»; «Me interesa, pero necesito organizarme»; «Por ahora quiero explorar mis opciones».
3. **¿Cuándo te gustaría comenzar?** Una opción: «Lo antes posible»; «En los próximos 3 meses»; «En los próximos 6 meses»; «Solo estoy explorando».
4. **¿Qué te gustaría conseguir con una asesoría?** Una opción: «Encontrar la mejor manera de comenzar»; «Mejorar lo que ya tengo»; «Comparar alternativas para mis objetivos»; «Recibir orientación para tomar una decisión».

No preguntar cantidades, ingresos, saldos ni agregar una quinta pregunta. Clasificación de ruta: listo + pronto → destacar asesoría; necesita organizarse o explora → destacar Aprende; si necesita organizarse aunque quiera comenzar pronto, Aprende primero, asesoría disponible. Esta clasificación NO determina capacidad económica ni elegibilidad.

## 6. Educación y asistente
- Muestra pública introductoria «Tu dinero, tus metas y tu tranquilidad» (~3 minutos).
- Tres rutas registradas: retiro; protección; ahorro/inversión. Propuesta de tres microlecciones por ruta, 3–5 minutos cada una; contenido exacto sujeto a revisión.
- Asistente guiado (FAQ y navegación), sin IA generativa en MVP; no recomendar productos específicos.
- El usuario puede actualizar disposición y plazo; Advisor solo recibe datos al solicitar contacto con consentimiento.

## 7. Advisor y citas
Módulos: Prospectos (folio, origen, intereses, cuestionarios autorizados), Seguimiento (notas, tareas, próximos pasos), Agenda (reserva, bienvenida, confirmación, recordatorios, cancelación/reprogramación, asistencia).
- La cita se reserva automáticamente al confirmar el proveedor; el asesor NO necesita aprobarla.
- Bienvenida humana por WhatsApp o correo, según preferencia del cliente, con plantilla editable y registro manual. No condiciona la reserva.
- Correo automático con detalles y enlace de gestión. Confirmación de asistencia expresa; no cancelar por silencio.
- El asesor marca sesión realizada/no-show y documenta el resultado; diagnóstico profundo exclusivamente humano.
- WhatsApp Business Platform y sincronización de mensajes fuera del MVP; diseñar interfaz de integración futura.

## 8. Límites, privacidad y medidas de éxito
No prometer rendimientos, exenciones fiscales, devoluciones SAT ni elegibilidad. Aviso de privacidad y consentimiento granular; autorización explícita antes de compartir con asesor. No poner respuestas financieras en URL ni mensaje WhatsApp; solo folio opaco. Aislar información por asesor. Retención/borrado y reglas regulatorias requieren revisión jurídica antes del piloto público.

Métricas: finalización de cuestionario/precalificación; registro tras muestra; avance educativo; solicitudes; reservas confirmadas; asistencias, ausencias, reprogramaciones; asesorías que avanzan a propuesta. No inventar cifras de conversión.

## 9. Fuera de alcance MVP
CRM genérico, solución de deudas, recomendaciones automatizadas de productos, diagnóstico profundo automático, integración con aseguradoras, comisiones, chatbot generativo, WhatsApp Business Platform, LMS completo y motor propio de agenda.

## 10. Decisiones pendientes
- Reglas definitivas y textos exactos del semáforo, especialmente señales mixtas: inversiones/PPR/hipoteca + dificultad de tarjeta → ámbar (acordado); no asumir que un crédito por sí solo implica riesgo.
- Proveedor de calendario del asesor piloto y forma verificable de conciliar reservas con prospectos/folios.
- Medio y proveedor de envío de correos, permisos y límites; detalles de autenticación y privacidad.
- Duración de sesiones, anticipación, recordatorios y reglas de cancelación como parámetros configurables.
