import 'dotenv/config';
import {
  AngularNodeAppEngine,
  createNodeRequestHandler,
  isMainModule,
  writeResponseToNodeResponse,
} from '@angular/ssr/node';
import express, { type Request, type Response } from 'express';

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { Resend } from 'resend';
import {
  AdminReservationStatus,
  ClientConfirmationStatus,
  createBlockedPeriodForAdmin,
  createReservationWithSlots,
  getClosingMinutesForDate,
  type ReservationCreateConflictReason,
  deleteClientCardFromDb,
  deleteCierreCajaFromDb,
  deleteBlockedPeriodForAdmin,
  deleteReservationById,
  deleteStockProductFromDb,
  deleteUserFromDb,
  getDatabasePoolForIntegrations,
  getAvailableSlotsForDate,
  getManuallyBlockedSlotsForDate,
  listBlockedPeriodsForAdmin,
  listOpenDaysForAdmin,
  openDayForAdmin,
  closeOpenedDayForAdmin,
  loadAllCierresFromDb,
  listReservationsForAdmin,
  getReservationByIdForAdmin,
  loadAllClientCardsFromDb,
  loadAllDailyPaymentsFromDb,
  loadAllStockProductsFromDb,
  loadAllUsersFromDb,
  markReservationClientReminderSentAt,
  markReservationSignalPaymentReminderSentAt,
  saveCierreCajaToDb,
  saveClientCardToDb,
  saveDailyPaymentToDb,
  saveStockProductToDb,
  saveUserToDb,
  updateClientGiftVouchersInDb,
  updateReservationAdminStatus,
  updateReservationClientConfirmationStatus,
  updateReservationPaymentReceived,
  registerReservationSignalPayment,
  createAlert,
  getAllAlerts,
  getAlertById,
  getAlertsByClientEmail,
  getAlertsForSlot,
  updateAlertStatus,
  updateAlertApprovalStatus,
  deleteAlert,
  updateReservationByAdmin,
  updateReservationDetailsByAdmin,
  createWaitlistReservation,
  type DiscountMetadata,
} from './shared/reservas-db';
import {
  getPackPriceByName,
  getServicePriceByName,
  getProvisionalReservationHoursByName,
  requiresReservationSignalByName,
} from './shared/pack-prices';
import {
  createNotification,
  getAllNotifications,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  deleteNotification,
  clearReadNotifications,
  initializeNotificationsSchema,
  setNotificationsPool,
} from './shared/notifications-db';

const browserDistFolder = join(import.meta.dirname, '../browser');
const app = express();
const serverStartedAtIso = new Date().toISOString();
let notificationsDegradedMode = false;
const notificationStreamClients = new Set<Response>();
let runtimeDetectedPublicBaseUrl: string | null = null;

const broadcastNotificationsRefresh = (): void => {
  const payload = `data: ${JSON.stringify({ updatedAtIso: new Date().toISOString() })}\n\n`;

  Array.from(notificationStreamClients).forEach((client) => {
    if (client.writableEnded || client.destroyed) {
      notificationStreamClients.delete(client);
      return;
    }

    try {
      client.write(payload);
    } catch {
      notificationStreamClients.delete(client);
    }
  });
};

const createNotificationAndBroadcast = async (
  payload: Parameters<typeof createNotification>[0],
): Promise<Awaited<ReturnType<typeof createNotification>>> => {
  const notification = await createNotification(payload);
  broadcastNotificationsRefresh();
  return notification;
};

// Acciones de la clienta vía enlace de email; se deduplica porque el enlace puede abrirse varias veces.
// Devuelve true solo si la notificación es nueva (sirve para no repetir tampoco el email a admin).
const createOnlineReservationNotification = async (payload: {
  type: 'reserva_confirmada' | 'cancelacion_reserva';
  title: string;
  message: string;
  relatedId: string;
}): Promise<boolean> => {
  try {
    const existing = await getAllNotifications();
    const duplicateExists = existing.some(
      (notification) =>
        notification.relatedId === payload.relatedId && notification.type === payload.type,
    );

    if (duplicateExists) {
      return false;
    }

    await createNotificationAndBroadcast({
      ...payload,
      actionUrl: `/admin/reservas?id=${payload.relatedId}`,
    });
    return true;
  } catch (error) {
    console.error('Error creando notificación de acción online de la clienta:', error);
    return false;
  }
};

const startBirthdayNotificationScheduler = (): void => {
  const run = async (): Promise<void> => {
    try {
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      const monthDay = `${tomorrow.getMonth() + 1}`.padStart(2, '0') + '-' + `${tomorrow.getDate()}`.padStart(2, '0');
      const notificationYear = tomorrow.getFullYear();
      const existingNotifications = await getAllNotifications();

      for (const card of clientCardsById.values()) {
        const birthDate = `${card.birthDateIso ?? ''}`.trim();

        if (!/^\d{4}-\d{2}-\d{2}$/.test(birthDate) || birthDate.slice(5) !== monthDay) {
          continue;
        }

        const relatedId = `cumpleanos-${card.id}-${notificationYear}`;
        if (existingNotifications.some((notification) => notification.relatedId === relatedId)) {
          continue;
        }

        await createNotificationAndBroadcast({
          type: 'cumpleanos_cliente',
          title: `Cumpleaños mañana: ${card.fullName}`,
          message: `${card.fullName} cumple años mañana (${monthDay.split('-').reverse().join('/')}).`,
          relatedId,
          actionUrl: `/admin-panel?tab=clientes&clientId=${encodeURIComponent(card.id)}`,
        });
      }
    } catch (error) {
      console.error('Error ejecutando scheduler de cumpleaños:', error);
    }
  };

  void run();
  setInterval(() => void run(), 15 * 60 * 1000);
};

const triggerLowStockNotificationIfNeeded = async (
  product: Pick<StockProductItem, 'id' | 'productName' | 'quantity'>,
  previousQuantity: number,
): Promise<void> => {
  if (product.quantity > 3 || previousQuantity <= 3) {
    return;
  }

  const message = `Atención quedan pocas unidades de ${product.productName} en el almacén`;
  const notifications = await getAllNotifications();
  const duplicateExists = notifications.some(
    (notification) =>
      notification.message === message ||
      (notification.relatedId === product.id &&
        notification.message.includes('quedan pocas unidades de') &&
        notification.message.includes(product.productName)),
  );

  if (duplicateExists) {
    return;
  }

  await createNotificationAndBroadcast({
    type: 'aviso_importante',
    title: 'Atención',
    message,
    relatedId: product.id,
    actionUrl: '/admin-panel?tab=almacen',
  });
};

const extractHostname = (value: string | undefined): string | null => {
  if (!value) {
    return null;
  }

  const trimmed = value.trim();

  if (!trimmed) {
    return null;
  }

  try {
    return new URL(trimmed).hostname;
  } catch {
    // Allows plain hostnames coming from env vars.
    return trimmed.replace(/^https?:\/\//i, '').split('/')[0] || null;
  }
};

const envHosts = [
  ...(process.env['NG_ALLOWED_HOSTS']
    ?.split(',')
    .map((host) => host.trim())
    .filter(Boolean) ?? []),
  extractHostname(process.env['APP_BASE_URL']),
  extractHostname(process.env['RENDER_EXTERNAL_URL']),
  process.env['RENDER_EXTERNAL_HOSTNAME']?.trim() || null,
].filter((host): host is string => Boolean(host));

const allowedHosts = ['localhost', '127.0.0.1', '::1', ...new Set(envHosts)];
const angularApp = new AngularNodeAppEngine({ allowedHosts });

const getDatabaseTargetLabel = (): string => {
  const connectionString = process.env['DATABASE_URL']?.trim();

  if (!connectionString) {
    return 'DATABASE_URL:no-definida';
  }

  try {
    const parsed = new URL(connectionString);
    const dbName = parsed.pathname.replace(/^\//, '') || '(sin-db)';
    const user = parsed.username || '(sin-usuario)';
    return `${parsed.hostname}/${dbName} user=${user}`;
  } catch {
    return 'DATABASE_URL:formato-invalido';
  }
};

let adminOwnerEmail =
  process.env['ADMIN_OWNER_EMAIL']?.trim().toLowerCase() ?? 'ferperezsanchez@gmail.com';
const ADMIN_NOTIFICATIONS_EMAIL = 'arena.hairstudio@gmail.com';
const resendAllowedRecipient = process.env['RESEND_ALLOWED_TO']?.trim().toLowerCase() ?? '';
const adminMagicSecret = process.env['ADMIN_MAGIC_SECRET'] ?? process.env['RESEND_API_KEY'] ?? '';
const adminCookieName = 'arena_admin_session';
const authCookieName = 'arena_auth_session';
const clientCookieName = 'arena_client_session';
const configuredAuthSessionSecret = process.env['AUTH_SESSION_SECRET']?.trim() ?? '';
const isProductionEnvironment = process.env['NODE_ENV'] === 'production';
const authSessionSecret =
  configuredAuthSessionSecret ||
  (isProductionEnvironment ? '' : adminMagicSecret.trim() || 'arena-dev-auth-secret');
const reservationConfirmationSecret =
  process.env['RESERVATION_CONFIRMATION_SECRET']?.trim() || authSessionSecret;
const adminEmployeeEmails = new Set(
  (process.env['ADMIN_EMPLOYEE_EMAILS'] ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean),
);

const isLocalHostname = (hostname: string): boolean => {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized.endsWith('.local')
  );
};

const normalizeBaseUrl = (value: string | undefined | null): string | null => {
  if (!value) {
    return null;
  }

  const trimmed = value.trim();

  if (!trimmed) {
    return null;
  }

  try {
    return new URL(trimmed).origin;
  } catch {
    try {
      if (/^[a-z0-9.-]+(?::\d+)?$/i.test(trimmed)) {
        const protocol = isLocalHostname(trimmed.split(':')[0] ?? '') ? 'http' : 'https';
        return new URL(`${protocol}://${trimmed}`).origin;
      }
    } catch {
      return null;
    }
  }

  return null;
};

const getPublicAppBaseUrl = (): string => {
  const candidates = [
    runtimeDetectedPublicBaseUrl,
    process.env['APP_BASE_URL'],
    process.env['PUBLIC_APP_URL'],
    process.env['RENDER_EXTERNAL_URL'],
    process.env['RENDER_EXTERNAL_HOSTNAME'],
    process.env['VERCEL_URL'],
    process.env['URL'],
  ]
    .map((value) => normalizeBaseUrl(value))
    .filter((value): value is string => Boolean(value));

  if (candidates.length > 0) {
    const nonLocalCandidate = candidates.find((candidate) => {
      try {
        return !isLocalHostname(new URL(candidate).hostname);
      } catch {
        return false;
      }
    });

    if (nonLocalCandidate) {
      return nonLocalCandidate;
    }

    return candidates[0];
  }

  const port = process.env['PORT']?.trim() || '4000';
  return `http://localhost:${port}`;
};

const rememberPublicBaseUrlFromRequest = (req: Request): void => {
  const forwardedProtoRaw = `${req.headers['x-forwarded-proto'] ?? ''}`
    .split(',')[0]
    ?.trim()
    .toLowerCase();
  const protocol =
    forwardedProtoRaw === 'http' || forwardedProtoRaw === 'https'
      ? forwardedProtoRaw
      : req.protocol === 'https'
        ? 'https'
        : 'http';
  const forwardedHost = `${req.headers['x-forwarded-host'] ?? ''}`.split(',')[0]?.trim();
  const host = `${req.headers.host ?? ''}`.trim();

  const candidateOrigins = [forwardedHost, host]
    .filter((value): value is string => Boolean(value))
    .map((value) => normalizeBaseUrl(`${protocol}://${value}`))
    .filter((value): value is string => Boolean(value));

  const publicOrigin = candidateOrigins.find((origin) => {
    try {
      return !isLocalHostname(new URL(origin).hostname);
    } catch {
      return false;
    }
  });

  if (publicOrigin) {
    runtimeDetectedPublicBaseUrl = publicOrigin;
  }
};

function resolveEmailRecipient(email: string): string {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) {
    return normalizedEmail;
  }

  if (!resendAllowedRecipient) {
    return normalizedEmail;
  }

  if (normalizedEmail !== resendAllowedRecipient) {
    console.info(
      `[EMAIL TEST MODE] Reenviando correo desde ${normalizedEmail} a destinatario permitido ${resendAllowedRecipient}`,
    );
  }

  return resendAllowedRecipient;
}

const getAlertDurationMinutes = (alert: { startTime: string; endTime: string }): number => {
  const startMinutes =
    Number.parseInt(alert.startTime.slice(0, 2), 10) * 60 +
    Number.parseInt(alert.startTime.slice(3, 5), 10);
  const endMinutes =
    Number.parseInt(alert.endTime.slice(0, 2), 10) * 60 +
    Number.parseInt(alert.endTime.slice(3, 5), 10);

  return Math.max(endMinutes - startMinutes, 0);
};

async function sendAlertNotificationToClient(alert: {
  clientEmail: string;
  appointmentTypeName: string;
  dateIso: string;
  startTime: string;
}): Promise<boolean> {
  const apiKey = process.env['RESEND_API_KEY'];
  const fromEmail = process.env['RESEND_FROM_EMAIL'] ?? 'onboarding@resend.dev';

  if (!apiKey) {
    return false;
  }

  const resend = new Resend(apiKey);
  const emailTarget = resolveEmailRecipient(alert.clientEmail);
  const html = buildAlertFreedEmailHtml({
    customerName: 'Cliente',
    appointmentTypeName: alert.appointmentTypeName,
    dateIso: alert.dateIso,
    startTime: alert.startTime,
  });

  const sendResult = await resend.emails.send({
    from: fromEmail,
    to: emailTarget,
    subject: `Hueco disponible - ${alert.appointmentTypeName} (${alert.dateIso} ${alert.startTime})`,
    html,
  });

  return !sendResult.error;
}

async function notifyFreedSlotAlerts(reservation: {
  dateIso: string;
  startTime: string;
  endTime: string;
  appointmentTypeName: string;
}): Promise<void> {
  try {
    const startMinutes =
      Number.parseInt(reservation.startTime.slice(0, 2), 10) * 60 +
      Number.parseInt(reservation.startTime.slice(3, 5), 10);
    const endMinutes =
      Number.parseInt(reservation.endTime.slice(0, 2), 10) * 60 +
      Number.parseInt(reservation.endTime.slice(3, 5), 10);
    const alertsById = new Map<string, Awaited<ReturnType<typeof getAlertsForSlot>>[number]>();

    for (let current = startMinutes; current < endMinutes; current += 30) {
      const hour = Math.floor(current / 60)
        .toString()
        .padStart(2, '0');
      const minutes = (current % 60).toString().padStart(2, '0');
      const slotTime = `${hour}:${minutes}`;
      const slotAlerts = await getAlertsForSlot(reservation.dateIso, slotTime);

      for (const alert of slotAlerts) {
        alertsById.set(alert.id, alert);
      }
    }

    const alerts = Array.from(alertsById.values());
    const approvedAlerts = alerts.filter((alert) => alert.approvalStatus === 'approved');

    if (approvedAlerts.length === 0) {
      return;
    }

    for (const alert of approvedAlerts) {
      const sendOk = await sendAlertNotificationToClient(alert);

      if (sendOk) {
        await updateAlertStatus(alert.id, 'completed');
      }
    }
  } catch (alertError) {
    console.error('Error notificando alertas al liberar reserva:', alertError);
  }
}

async function notifyFreedSlotWaitlist(reservation: {
  dateIso: string;
  startTime: string;
  endTime: string;
  appointmentTypeName: string;
}): Promise<void> {
  try {
    const apiKey = process.env['RESEND_API_KEY'];
    if (!apiKey) {
      return;
    }

    const waitlistReservations = (await listReservationsForAdmin()).filter(
      (item) =>
        item.additionalComments.trim().startsWith('[LISTA_DE_ESPERA]') &&
        item.adminStatus !== 'rejected' &&
        item.dateIso === reservation.dateIso &&
        item.startTime === reservation.startTime,
    );

    if (waitlistReservations.length === 0) {
      return;
    }

    const fromEmail = process.env['RESEND_FROM_EMAIL'] ?? 'onboarding@resend.dev';
    const resend = new Resend(apiKey);

    for (const waitlistReservation of waitlistReservations) {
      const emailTarget = resolveEmailRecipient(waitlistReservation.customerEmail);
      const bookingUrl = `${getPublicAppBaseUrl()}/reservas/calendario?date=${encodeURIComponent(
        reservation.dateIso,
      )}`;
      const html = buildAlertFreedEmailHtml({
        customerName: waitlistReservation.customerName,
        appointmentTypeName: waitlistReservation.appointmentTypeName,
        dateIso: reservation.dateIso,
        startTime: reservation.startTime,
        bookingUrl,
      });
      const sendResult = await resend.emails.send({
        from: fromEmail,
        to: emailTarget,
        subject: `Disponibilidad para reservar - ${waitlistReservation.appointmentTypeName} (${reservation.dateIso} ${reservation.startTime})`,
        html,
      });

      if (!sendResult.error) {
        await deleteReservationById(waitlistReservation.id);
      }
    }
  } catch (error) {
    console.error('Error notificando solicitudes de lista de espera:', error);
  }
}

async function notifyFreedAvailability(reservation: {
  dateIso: string;
  startTime: string;
  endTime: string;
  appointmentTypeName: string;
}): Promise<void> {
  await Promise.all([notifyFreedSlotAlerts(reservation), notifyFreedSlotWaitlist(reservation)]);
}

async function notifyRejectedReservation(reservation: {
  customerEmail: string;
  customerName: string;
  appointmentTypeName: string;
  dateIso: string;
  startTime: string;
}): Promise<void> {
  try {
    const apiKey = process.env['RESEND_API_KEY'];
    const fromEmail = process.env['RESEND_FROM_EMAIL'] ?? 'onboarding@resend.dev';
    const recipientEmail = reservation.customerEmail.trim().toLowerCase();

    if (!apiKey || !recipientEmail) {
      return;
    }

    const resend = new Resend(apiKey);
    const websiteUrl = 'https://www.www.arenahairstudio.com/reservas';
    const html = buildReservationRejectedEmailHtml({
      customerName: reservation.customerName,
      appointmentTypeName: reservation.appointmentTypeName,
      dateIso: reservation.dateIso,
      startTime: reservation.startTime,
      establishmentPhone: '919521611',
      websiteUrl,
    });

    const sendResult = await resend.emails.send({
      from: fromEmail,
      to: resolveEmailRecipient(recipientEmail),
      subject: `Reserva no confirmada - ${reservation.appointmentTypeName} (${reservation.dateIso} ${reservation.startTime})`,
      html,
    });

    if (sendResult.error) {
      throw new Error(sendResult.error.message || 'Resend rechazó el envío del email de rechazo.');
    }
  } catch (error) {
    console.error('Error enviando email de reserva rechazada:', error);
  }
}

async function notifyAcceptedReservation(reservation: {
  customerEmail: string;
  customerName: string;
  customerPhone: string;
  appointmentTypeName: string;
  dateIso: string;
  startTime: string;
}): Promise<void> {
  try {
    const apiKey = process.env['RESEND_API_KEY'];
    const fromEmail = process.env['RESEND_FROM_EMAIL'] ?? 'onboarding@resend.dev';
    const recipientEmail = reservation.customerEmail.trim().toLowerCase();

    if (!apiKey || !recipientEmail) {
      return;
    }

    const resend = new Resend(apiKey);
    const html = buildReservationEmailHtml({
      customerName: reservation.customerName,
      appointmentTypeName: reservation.appointmentTypeName,
      provisionalHoldHours: 0,
      dateIso: reservation.dateIso,
      time: reservation.startTime,
      establishmentAddress: 'C. de Castilla, 4, 28320 Pinto, Madrid',
      establishmentPhone: '919521611',
      bizumPhone: '614716238',
    });

    const sendResult = await resend.emails.send({
      from: fromEmail,
      to: resolveEmailRecipient(recipientEmail),
      subject: `Reserva confirmada - ${reservation.appointmentTypeName} (${reservation.dateIso} ${reservation.startTime})`,
      html,
    });

    if (sendResult.error) {
      throw new Error(
        sendResult.error.message || 'Resend rechazó el envío del email de confirmación.',
      );
    }
  } catch (error) {
    console.error('Error enviando email de reserva confirmada:', error);
  }
}

// Packs y bonos se reservan como "Pack"; el resto del catálogo son tratamientos.
const getReservationKindLabel = (appointmentTypeName: string): 'Pack' | 'Tratamiento' => {
  const mainService = `${appointmentTypeName ?? ''}`.split('+')[0]?.trim() ?? '';
  return /^(pack|bono)\b/i.test(mainService) ? 'Pack' : 'Tratamiento';
};

const formatDateIsoForEmail = (dateIso: string): string => {
  const parsed = new Date(`${dateIso}T00:00:00`);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso) || Number.isNaN(parsed.getTime())) {
    return dateIso;
  }

  const weekday = parsed.toLocaleDateString('es-ES', { weekday: 'long' });
  const [year, month, day] = dateIso.split('-');
  return `${weekday.charAt(0).toUpperCase()}${weekday.slice(1)} ${day}/${month}/${year}`;
};

type AdminReservationEventKind = 'nueva_reserva' | 'cancelacion' | 'confirmacion';

const ADMIN_RESERVATION_EVENT_LABELS: Record<
  AdminReservationEventKind,
  { heading: string; subject: string; log: string; intro: string; footer: string; gradient: string }
> = {
  nueva_reserva: {
    heading: 'Nueva reserva online',
    subject: 'Nueva reserva online',
    log: 'nueva reserva online',
    intro: 'Una clienta ha reservado directamente en tu agenda:',
    footer:
      'La cita ya está en tu agenda. Puedes traspasarla a otra trabajadora desde el panel si lo prefieres.',
    gradient: 'linear-gradient(135deg,#c97b63 0%,#d9a441 100%)',
  },
  cancelacion: {
    heading: 'Cancelación online de cita',
    subject: 'Cancelación online',
    log: 'cancelación online',
    intro: 'Una clienta ha solicitado cancelar su cita desde el enlace del email:',
    footer:
      'La cita sigue en la agenda hasta que el equipo la gestione desde el panel (aceptar la cancelación o contactar con la clienta).',
    gradient: 'linear-gradient(135deg,#a63d2a 0%,#c97b63 100%)',
  },
  confirmacion: {
    heading: 'Cita confirmada online',
    subject: 'Cita confirmada online',
    log: 'confirmación online',
    intro: 'Una clienta ha confirmado su cita desde el enlace del email:',
    footer: 'No hace falta hacer nada: la cita queda marcada como confirmada en la agenda.',
    gradient: 'linear-gradient(135deg,#3d8c54 0%,#8fbf7a 100%)',
  },
};

const buildAdminReservationEventEmailHtml = (data: {
  kind: AdminReservationEventKind;
  customerName: string;
  customerPhone?: string;
  appointmentTypeName: string;
  dateIso: string;
  time: string;
}): string => {
  const customerName = escapeHtml(data.customerName);
  const customerPhone = escapeHtml(data.customerPhone ?? '');
  const appointmentTypeName = escapeHtml(data.appointmentTypeName);
  const reservationKind = getReservationKindLabel(data.appointmentTypeName);
  const dateLabel = escapeHtml(formatDateIsoForEmail(data.dateIso));
  const time = escapeHtml(data.time);
  const labels = ADMIN_RESERVATION_EVENT_LABELS[data.kind] ?? ADMIN_RESERVATION_EVENT_LABELS.nueva_reserva;
  const { heading, intro, footer } = labels;
  const headerGradient = labels.gradient;

  return `
    <div style="background:#fcf3ea;padding:24px;font-family:Inter,Segoe UI,Roboto,Arial,sans-serif;color:#3b2f2a;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;background:#fff9f4;border-radius:16px;overflow:hidden;border:1px solid #e8d8c9;">
        <tr>
          <td style="background:${headerGradient};padding:24px;">
            <p style="margin:0 0 6px;color:#fff6ee;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;">Arena Hair Studio</p>
            <h1 style="margin:0;color:#ffffff;font-size:22px;line-height:1.25;">${heading}</h1>
          </td>
        </tr>
        <tr>
          <td style="padding:24px;">
            <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#5a4a42;">${intro}</p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:#fff;border:1px solid #ecd9ca;border-radius:12px;overflow:hidden;">
              <tr><td style="padding:14px 16px;border-bottom:1px solid #f1e4d9;font-size:14px;"><strong>Clienta</strong><br><span style="color:#7a675d;">${customerName}</span></td></tr>
              ${customerPhone ? `<tr><td style="padding:14px 16px;border-bottom:1px solid #f1e4d9;font-size:14px;"><strong>Teléfono</strong><br><span style="color:#7a675d;">${customerPhone}</span></td></tr>` : ''}
              <tr><td style="padding:14px 16px;border-bottom:1px solid #f1e4d9;font-size:14px;"><strong>Tipo de reserva</strong><br><span style="color:#7a675d;">${reservationKind}</span></td></tr>
              <tr><td style="padding:14px 16px;border-bottom:1px solid #f1e4d9;font-size:14px;"><strong>${reservationKind}</strong><br><span style="color:#7a675d;">${appointmentTypeName}</span></td></tr>
              <tr><td style="padding:14px 16px;border-bottom:1px solid #f1e4d9;font-size:14px;"><strong>Fecha</strong><br><span style="color:#7a675d;">${dateLabel}</span></td></tr>
              <tr>              <td style="padding:14px 16px;font-size:14px;"><strong>Hora (España)</strong><br><span style="color:#7a675d;">${time}</span></td></tr>
            </table>
            <p style="margin:16px 0 0;font-size:12px;line-height:1.55;color:#8f7b6f;">${footer}</p>
          </td>
        </tr>
      </table>
    </div>
  `;
};

const buildAdminWaitlistEmailHtml = (data: {
  customerName: string;
  customerPhone: string;
  customerEmail: string;
  appointmentTypeName: string;
  dateIso: string;
  time: string;
  variant?: 'waitlist' | 'slot_alert';
}): string => {
  const customerName = escapeHtml(data.customerName);
  const customerPhone = escapeHtml(data.customerPhone);
  const customerEmail = escapeHtml(data.customerEmail);
  const appointmentTypeName = escapeHtml(data.appointmentTypeName);
  const dateIso = escapeHtml(data.dateIso);
  const time = escapeHtml(data.time);
  const isSlotAlert = data.variant === 'slot_alert';
  const title = isSlotAlert ? 'Nueva alerta de hueco' : 'Nueva lista de espera';
  const intro = isSlotAlert
    ? 'Una clienta ha pedido que se le avise si queda libre este hueco:'
    : 'Una clienta quiere ese día/hora pero está completo. Se ha apuntado a la lista de espera:';
  const footer = isSlotAlert
    ? 'La alerta está pendiente de aprobación en el panel. Si se libera el hueco, la clienta recibirá un aviso automático.'
    : 'La solicitud está en "Citas sin asignar". Al asignarla y confirmarla, la clienta recibirá el email de confirmación automáticamente.';

  return `
    <div style="background:#fcf3ea;padding:24px;font-family:Inter,Segoe UI,Roboto,Arial,sans-serif;color:#3b2f2a;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;background:#fff9f4;border-radius:16px;overflow:hidden;border:1px solid #e8d8c9;">
        <tr>
          <td style="background:linear-gradient(135deg,#c97b63 0%,#d9a441 100%);padding:24px;">
            <p style="margin:0 0 6px;color:#fff6ee;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;">Arena Hair Studio</p>
            <h1 style="margin:0;color:#ffffff;font-size:22px;line-height:1.25;">${title}</h1>
          </td>
        </tr>
        <tr>
          <td style="padding:24px;">
            <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#5a4a42;">${intro}</p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:#fff;border:1px solid #ecd9ca;border-radius:12px;overflow:hidden;">
              <tr><td style="padding:14px 16px;border-bottom:1px solid #f1e4d9;font-size:14px;"><strong>Clienta</strong><br><span style="color:#7a675d;">${customerName}</span></td></tr>
              <tr><td style="padding:14px 16px;border-bottom:1px solid #f1e4d9;font-size:14px;"><strong>Teléfono</strong><br><span style="color:#7a675d;">${customerPhone}</span></td></tr>
              <tr><td style="padding:14px 16px;border-bottom:1px solid #f1e4d9;font-size:14px;"><strong>Email</strong><br><span style="color:#7a675d;">${customerEmail}</span></td></tr>
              <tr><td style="padding:14px 16px;border-bottom:1px solid #f1e4d9;font-size:14px;"><strong>Tratamiento / pack</strong><br><span style="color:#7a675d;">${appointmentTypeName}</span></td></tr>
              <tr><td style="padding:14px 16px;border-bottom:1px solid #f1e4d9;font-size:14px;"><strong>Fecha deseada</strong><br><span style="color:#7a675d;">${dateIso}</span></td></tr>
              <tr><td style="padding:14px 16px;font-size:14px;"><strong>Hora deseada</strong><br><span style="color:#7a675d;">${time}</span></td></tr>
            </table>
            <p style="margin:16px 0 0;font-size:12px;line-height:1.55;color:#8f7b6f;">${footer}</p>
          </td>
        </tr>
      </table>
    </div>
  `;
};

async function notifyAdminReservationEvent(data: {
  kind: AdminReservationEventKind;
  customerName: string;
  customerPhone?: string;
  appointmentTypeName: string;
  dateIso: string;
  time: string;
}): Promise<void> {
  const eventLabel = (ADMIN_RESERVATION_EVENT_LABELS[data.kind] ?? ADMIN_RESERVATION_EVENT_LABELS.nueva_reserva).log;

  try {
    const apiKey = process.env['RESEND_API_KEY'];
    const fromEmail = process.env['RESEND_FROM_EMAIL'] ?? 'onboarding@resend.dev';

    if (!apiKey) {
      return;
    }

    const reservationKind = getReservationKindLabel(data.appointmentTypeName);
    const subjectPrefix = (ADMIN_RESERVATION_EVENT_LABELS[data.kind] ?? ADMIN_RESERVATION_EVENT_LABELS.nueva_reserva).subject;
    const resend = new Resend(apiKey);
    const sendResult = await resend.emails.send({
      from: fromEmail,
      to: resolveEmailRecipient(ADMIN_NOTIFICATIONS_EMAIL),
      subject: `${subjectPrefix} - ${data.customerName} · ${reservationKind}: ${data.appointmentTypeName} (${data.dateIso} ${data.time})`,
      html: buildAdminReservationEventEmailHtml(data),
    });

    if (sendResult.error) {
      throw new Error(sendResult.error.message || `Resend rechazó el aviso de ${eventLabel}.`);
    }
  } catch (error) {
    console.error(`Error enviando aviso de ${eventLabel} a admin:`, error);
  }
}

async function notifyAdminNewReservation(data: {
  customerName: string;
  customerPhone?: string;
  appointmentTypeName: string;
  dateIso: string;
  time: string;
}): Promise<void> {
  await notifyAdminReservationEvent({ ...data, kind: 'nueva_reserva' });
}

async function notifyAdminReservationCancellation(data: {
  customerName: string;
  customerPhone?: string;
  appointmentTypeName: string;
  dateIso: string;
  time: string;
}): Promise<void> {
  await notifyAdminReservationEvent({ ...data, kind: 'cancelacion' });
}

async function notifyAdminReservationConfirmation(data: {
  customerName: string;
  customerPhone?: string;
  appointmentTypeName: string;
  dateIso: string;
  time: string;
}): Promise<void> {
  await notifyAdminReservationEvent({ ...data, kind: 'confirmacion' });
}

async function notifyAdminWaitlistSignup(data: {
  customerName: string;
  customerPhone: string;
  customerEmail: string;
  appointmentTypeName: string;
  dateIso: string;
  time: string;
  variant?: 'waitlist' | 'slot_alert';
}): Promise<void> {
  const isSlotAlert = data.variant === 'slot_alert';
  try {
    const apiKey = process.env['RESEND_API_KEY'];
    const fromEmail = process.env['RESEND_FROM_EMAIL'] ?? 'onboarding@resend.dev';

    if (!apiKey) {
      return;
    }

    const resend = new Resend(apiKey);
    const sendResult = await resend.emails.send({
      from: fromEmail,
      to: resolveEmailRecipient(ADMIN_NOTIFICATIONS_EMAIL),
      subject: `${isSlotAlert ? 'Alerta de hueco' : 'Lista de espera'} - ${data.customerName} · ${data.appointmentTypeName} (${data.dateIso} ${data.time})`,
      html: buildAdminWaitlistEmailHtml(data),
    });

    if (sendResult.error) {
      throw new Error(
        sendResult.error.message ||
          `Resend rechazó el aviso de ${isSlotAlert ? 'alerta de hueco' : 'lista de espera'}.`,
      );
    }
  } catch (error) {
    console.error(
      `Error enviando aviso de ${isSlotAlert ? 'alerta de hueco' : 'lista de espera'} a admin:`,
      error,
    );
  }
}

type ReservationClientDecision = 'confirm' | 'reject';

interface ReservationConfirmationTokenPayload {
  reservationId: string;
  action: ReservationClientDecision;
  exp: number;
}

const buildReservationReminderEmailHtml = (data: {
  customerName: string;
  appointmentTypeName: string;
  dateIso: string;
  startTime: string;
  confirmUrl: string;
  rejectUrl: string;
}): string => {
  const safeName = escapeHtml(data.customerName || 'Cliente');
  const safeType = escapeHtml(data.appointmentTypeName);
  const safeDate = escapeHtml(data.dateIso);
  const safeStart = escapeHtml(data.startTime);
  const safeConfirmUrl = escapeHtml(data.confirmUrl);
  const safeRejectUrl = escapeHtml(data.rejectUrl);

  return `
    <div style="background:#fcf3ea;padding:24px;font-family:Inter,Segoe UI,Roboto,Arial,sans-serif;color:#3b2f2a;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;background:#fff9f4;border-radius:16px;overflow:hidden;border:1px solid #e8d8c9;">
        <tr>
          <td style="background:linear-gradient(135deg,#c97b63 0%,#d9a441 100%);padding:24px;">
            <p style="margin:0 0 6px;color:#fff6ee;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;">Arena Hair Studio</p>
            <h1 style="margin:0;color:#ffffff;font-size:22px;line-height:1.25;">Confirma tu cita</h1>
          </td>
        </tr>
        <tr>
          <td style="padding:24px;">
            <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#5a4a42;">Hola ${safeName}, tu cita es en menos de 72 horas:</p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:#fff;border:1px solid #ecd9ca;border-radius:12px;overflow:hidden;">
              <tr><td style="padding:14px 16px;border-bottom:1px solid #f1e4d9;font-size:14px;"><strong>Servicio</strong><br><span style="color:#7a675d;">${safeType}</span></td></tr>
              <tr><td style="padding:14px 16px;border-bottom:1px solid #f1e4d9;font-size:14px;"><strong>Fecha</strong><br><span style="color:#7a675d;">${safeDate}</span></td></tr>
              <tr><td style="padding:14px 16px;font-size:14px;"><strong>Hora</strong><br><span style="color:#7a675d;">${safeStart}</span></td></tr>
            </table>

            <div style="margin-top:18px;display:flex;gap:10px;flex-wrap:wrap;">
              <a href="${safeConfirmUrl}" style="display:inline-block;background:#3d8c54;color:#fff;text-decoration:none;padding:11px 18px;border-radius:999px;font-weight:700;font-size:14px;">Confirmar cita</a>
            </div>

            <p style="margin:16px 0 0;font-size:12px;line-height:1.55;color:#8f7b6f;">Si necesitas modificar o cancelar la cita, contacta con el salón. La cita no se elimina automáticamente.</p>
          </td>
        </tr>
      </table>
    </div>
  `;
};

const createReservationConfirmationToken = (
  payload: ReservationConfirmationTokenPayload,
): string => {
  const payloadBase64 = toBase64Url(JSON.stringify(payload));
  const signature = createHmac('sha256', reservationConfirmationSecret)
    .update(payloadBase64)
    .digest('base64url');
  return `${payloadBase64}.${signature}`;
};

const verifyReservationConfirmationToken = (
  token: string,
): ReservationConfirmationTokenPayload | null => {
  const [payloadPart, signaturePart] = token.split('.');

  if (!payloadPart || !signaturePart) {
    return null;
  }

  try {
    const expectedSignature = createHmac('sha256', reservationConfirmationSecret)
      .update(payloadPart)
      .digest('base64url');

    if (signaturePart !== expectedSignature) {
      return null;
    }

    const parsed = JSON.parse(fromBase64Url(payloadPart)) as {
      reservationId?: unknown;
      action?: unknown;
      exp?: unknown;
    };

    if (
      typeof parsed.reservationId !== 'string' ||
      (parsed.action !== 'confirm' && parsed.action !== 'reject') ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }

    if (parsed.exp <= Date.now()) {
      return null;
    }

    return {
      reservationId: parsed.reservationId,
      action: parsed.action,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
};

const buildReservationDecisionResultHtml = (
  title: string,
  message: string,
  tone: 'success' | 'danger' | 'neutral' = 'neutral',
): string => {
  const badgeColor = tone === 'success' ? '#3d8c54' : tone === 'danger' ? '#b74b4b' : '#6b594f';

  return `
    <html>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${escapeHtml(title)}</title>
      </head>
      <body style="margin:0;background:#fcf3ea;font-family:Inter,Segoe UI,Roboto,Arial,sans-serif;color:#3b2f2a;">
        <div style="max-width:640px;margin:0 auto;padding:28px 18px;">
          <div style="background:#fff9f4;border:1px solid #e8d8c9;border-radius:16px;padding:24px;">
            <p style="margin:0 0 8px;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${badgeColor};">Arena Hair Studio</p>
            <h1 style="margin:0 0 12px;font-size:24px;line-height:1.25;">${escapeHtml(title)}</h1>
            <p style="margin:0;font-size:15px;line-height:1.6;color:#5a4a42;">${escapeHtml(message)}</p>
          </div>
        </div>
      </body>
    </html>
  `;
};

const getReservationStartMs = (dateIso: string, startTime: string): number | null => {
  const normalizedStartTime = normalizeReservationStartTimeForComparison(startTime);
  const utcGuessMs = Date.parse(`${dateIso}T${normalizedStartTime}:00Z`);

  if (Number.isNaN(utcGuessMs)) {
    return null;
  }

  const madridParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(utcGuessMs));
  const parts = Object.fromEntries(
    madridParts
      .filter(({ type }) => type !== 'literal')
      .map(({ type, value }) => [type, Number(value)]),
  ) as Record<string, number>;
  const madridGuessMs = Date.UTC(
    parts['year'],
    parts['month'] - 1,
    parts['day'],
    parts['hour'],
    parts['minute'],
    parts['second'],
  );
  const value = utcGuessMs - (madridGuessMs - utcGuessMs);

  return Number.isNaN(value) ? null : value;
};

const parseReservationClockToMinutes = (timeValue: string): number | null => {
  const normalized = `${timeValue ?? ''}`.trim();
  const match = normalized.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);

  if (!match) {
    return null;
  }

  const hours = Number(match[1]);
  const minutes = Number(match[2]);

  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) {
    return null;
  }

  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null;
  }

  return hours * 60 + minutes;
};

const formatMinutesToReservationClock = (totalMinutes: number): string => {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.floor(totalMinutes)));
  const hours = Math.floor(clamped / 60)
    .toString()
    .padStart(2, '0');
  const minutes = (clamped % 60).toString().padStart(2, '0');
  return `${hours}:${minutes}`;
};

const normalizeReservationStartTimeForComparison = (timeValue: string): string => {
  const minutes = parseReservationClockToMinutes(timeValue);

  if (minutes === null) {
    return `${timeValue ?? ''}`.trim();
  }

  return formatMinutesToReservationClock(minutes);
};

const normalizeReservationStartTimeToSlot = (timeValue: string): string => {
  const minutes = parseReservationClockToMinutes(timeValue);

  if (minutes === null) {
    return `${timeValue ?? ''}`.trim();
  }

  const rounded = Math.round(minutes / 30) * 30;
  return formatMinutesToReservationClock(rounded);
};

const normalizeReservationDurationToSlot = (durationMinutes: number): number => {
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
    return 30;
  }

  const rounded = Math.round(durationMinutes / 30) * 30;
  return Math.max(30, rounded);
};

const getDurationFromTimeRange = (startTime: string, endTime: string): number | null => {
  const startMinutes = parseReservationClockToMinutes(startTime);
  const endMinutes = parseReservationClockToMinutes(endTime);

  if (startMinutes === null || endMinutes === null) {
    return null;
  }

  const difference = endMinutes - startMinutes;

  if (!Number.isFinite(difference) || difference <= 0) {
    return null;
  }

  return difference;
};

const tryNormalizeLegacyReservationSchedule = async (
  reservation: {
    id: string;
    dateIso: string;
    startTime: string;
    endTime: string;
    durationMinutes: number;
  },
  payload: {
    appointmentTypeName: string;
    customerName: string;
    customerPhone: string;
    customerEmail: string;
    additionalComments?: string;
  },
  options: {
    allowClosedSchedule: boolean;
    maxConcurrentReservations: number;
  },
): Promise<void> => {
  const comparableStartTime = normalizeReservationStartTimeForComparison(reservation.startTime);
  const normalizedStartTime = normalizeReservationStartTimeToSlot(comparableStartTime);
  const durationFromRange = getDurationFromTimeRange(reservation.startTime, reservation.endTime);
  const effectiveDurationMinutes = durationFromRange ?? reservation.durationMinutes;
  const normalizedDurationMinutes = normalizeReservationDurationToSlot(effectiveDurationMinutes);
  const needsNormalization =
    reservation.startTime !== comparableStartTime ||
    comparableStartTime !== normalizedStartTime ||
    reservation.durationMinutes !== effectiveDurationMinutes ||
    effectiveDurationMinutes !== normalizedDurationMinutes;

  if (!needsNormalization) {
    return;
  }

  try {
    await updateReservationByAdmin(
      reservation.id,
      {
        dateIso: reservation.dateIso,
        startTime: normalizedStartTime,
        durationMinutes: normalizedDurationMinutes,
        appointmentTypeName: payload.appointmentTypeName,
        customerName: payload.customerName,
        customerPhone: payload.customerPhone,
        customerEmail: payload.customerEmail,
        additionalComments: payload.additionalComments,
      },
      options,
    );
  } catch (error) {
    console.warn('No se pudo normalizar horario legacy de reserva:', reservation.id, error);
  }
};

const CLIENT_CONFIRMATION_REMINDER_HOURS = 72;

const shouldSend48hReminder = (reservation: {
  dateIso: string;
  startTime: string;
  adminStatus: AdminReservationStatus;
  clientConfirmationStatus: ClientConfirmationStatus;
  clientConfirmationReminderSentAtIso?: string | null;
}): boolean => {
  if (reservation.adminStatus === 'rejected') {
    return false;
  }

  if (reservation.clientConfirmationStatus === 'confirmed') {
    return false;
  }

  if (reservation.clientConfirmationReminderSentAtIso) {
    return false;
  }

  const appointmentMs = getReservationStartMs(reservation.dateIso, reservation.startTime);

  if (appointmentMs === null) {
    return false;
  }

  const timeUntilMs = appointmentMs - Date.now();

  if (timeUntilMs <= 0) {
    return false;
  }

  return timeUntilMs <= CLIENT_CONFIRMATION_REMINDER_HOURS * 60 * 60 * 1000;
};

const send48hReservationReminder = async (reservation: {
  id: string;
  customerEmail: string;
  customerName: string;
  appointmentTypeName: string;
  dateIso: string;
  startTime: string;
}): Promise<boolean> => {
  const apiKey = process.env['RESEND_API_KEY'];
  const fromEmail = process.env['RESEND_FROM_EMAIL'] ?? 'onboarding@resend.dev';

  if (!apiKey) {
    return false;
  }

  const expiresAt = Date.now() + 72 * 60 * 60 * 1000;
  const confirmToken = createReservationConfirmationToken({
    reservationId: reservation.id,
    action: 'confirm',
    exp: expiresAt,
  });
  const rejectToken = createReservationConfirmationToken({
    reservationId: reservation.id,
    action: 'reject',
    exp: expiresAt,
  });
  const baseUrl = getPublicAppBaseUrl();
  const confirmUrl = `${baseUrl}/api/reservas/confirmacion?token=${encodeURIComponent(confirmToken)}`;
  const rejectUrl = `${baseUrl}/api/reservas/confirmacion?token=${encodeURIComponent(rejectToken)}`;

  const resend = new Resend(apiKey);
  const html = buildReservationReminderEmailHtml({
    customerName: reservation.customerName,
    appointmentTypeName: reservation.appointmentTypeName,
    dateIso: reservation.dateIso,
    startTime: reservation.startTime,
    confirmUrl,
    rejectUrl,
  });

  const sendResult = await resend.emails.send({
    from: fromEmail,
    to: resolveEmailRecipient(reservation.customerEmail),
    subject: `Confirma tu cita - ${reservation.appointmentTypeName} (${reservation.dateIso} ${reservation.startTime})`,
    html,
  });

  return !sendResult.error;
};

const dispatch48hReservationReminders = async (
  reservations: Array<{
    id: string;
    customerEmail: string;
    customerName: string;
    appointmentTypeName: string;
    dateIso: string;
    startTime: string;
    adminStatus: AdminReservationStatus;
    clientConfirmationStatus: ClientConfirmationStatus;
    clientConfirmationReminderSentAtIso?: string | null;
  }>,
): Promise<void> => {
  const candidates = reservations.filter((reservation) => shouldSend48hReminder(reservation));

  for (const reservation of candidates) {
    try {
      const sent = await send48hReservationReminder(reservation);

      if (sent) {
        await markReservationClientReminderSentAt(reservation.id, new Date().toISOString());
      }
    } catch (error) {
      console.error('Error enviando recordatorio de confirmación 48h:', error);
    }
  }
};

const reservationRequiresSignal = (appointmentTypeName: string): boolean =>
  appointmentTypeName
    .split(' + ')
    .some((serviceName) => requiresReservationSignalByName(serviceName.trim()));

const shouldSend48hSignalPaymentReminder = (reservation: {
  id: string;
  createdAtIso: string;
  appointmentTypeName: string;
  signalReceivedAtIso?: string | null;
  signalPaymentReminderSentAtIso?: string | null;
  adminStatus: AdminReservationStatus;
}): boolean => {
  if (
    !reservationRequiresSignal(reservation.appointmentTypeName) ||
    reservation.adminStatus === 'rejected' ||
    reservation.signalReceivedAtIso ||
    reservation.signalPaymentReminderSentAtIso
  ) {
    return false;
  }

  const createdAtMs = new Date(reservation.createdAtIso).getTime();

  return (
    Number.isFinite(createdAtMs) &&
    Date.now() - createdAtMs >= 48 * 60 * 60 * 1000
  );
};

const dispatch48hSignalPaymentReminders = async (
  reservations: Array<{
    id: string;
    createdAtIso: string;
    customerName: string;
    customerPhone: string;
    customerEmail: string;
    appointmentTypeName: string;
    dateIso: string;
    startTime: string;
    signalReceivedAtIso?: string | null;
    signalPaymentReminderSentAtIso?: string | null;
    adminStatus: AdminReservationStatus;
  }>,
): Promise<void> => {
  const candidates = reservations.filter((reservation) =>
    shouldSend48hSignalPaymentReminder(reservation),
  );

  for (const reservation of candidates) {
    try {
      await createNotificationAndBroadcast({
        type: 'senal_pago_pendiente',
        title: 'Señal pendiente de pago',
        message: `La clienta ${reservation.customerName} (${reservation.customerPhone}) no ha abonado la señal de ${reservation.appointmentTypeName}. Cita: ${reservation.dateIso} a las ${reservation.startTime}.`,
        relatedId: reservation.id,
        actionUrl: `/admin-panel?tab=agenda&reservationId=${encodeURIComponent(reservation.id)}`,
      });
      await markReservationSignalPaymentReminderSentAt(
        reservation.id,
        new Date().toISOString(),
      );
    } catch (error) {
      console.error('Error creando alerta de señal pendiente:', error);
    }
  }
};

type AppUserRole = 'superadmin' | 'admin' | 'client';
type EmployeeWorkStatus = 'idle' | 'working' | 'vacation' | 'sick_leave' | 'recovering_hours';
type EmployeeTrackingAction =
  | 'check_in'
  | 'check_out'
  | 'vacation'
  | 'sick_leave'
  | 'recovering_hours'
  | 'clear_status';

interface EmployeeTrackingHistoryItem {
  action: EmployeeTrackingAction;
  createdAtIso: string;
  note: string;
}

interface EmployeeTrackingInfo {
  workStatus: EmployeeWorkStatus;
  lastCheckInIso: string;
  lastCheckOutIso: string;
  vacationNote: string;
  sickLeaveNote: string;
  recoveryHoursNote: string;
  history: EmployeeTrackingHistoryItem[];
}

type EmployeePermission =
  | 'agenda_ver'
  | 'agenda_gestionar'
  | 'reservas_online'
  | 'bloqueos_gestionar'
  | 'reservas_ver'
  | 'reservas_gestionar'
  | 'reservas_borrar'
  | 'cierre_registrar'
  | 'caja_comparar'
  | 'estadisticas_ver'
  | 'clientes_gestionar'
  | 'almacen_gestionar'
  | 'cobros_gestionar';

const ALL_EMPLOYEE_PERMISSIONS: EmployeePermission[] = [
  'agenda_ver',
  'agenda_gestionar',
  'reservas_online',
  'bloqueos_gestionar',
  'reservas_ver',
  'reservas_gestionar',
  'reservas_borrar',
  'cierre_registrar',
  'caja_comparar',
  'estadisticas_ver',
  'clientes_gestionar',
  'almacen_gestionar',
  'cobros_gestionar',
];

interface AppUser {
  id: string;
  email: string;
  username: string;
  usernameLower: string;
  passwordHash: string;
  role: AppUserRole;
  createdAtIso: string;
  tracking: EmployeeTrackingInfo;
  permissions?: EmployeePermission[];
}

interface AppSession {
  isAuthenticated: boolean;
  isAdmin: boolean;
  email: string;
  username: string;
  role: AppUserRole | '';
}

interface AdminEmployeeItem {
  email: string;
  username: string;
  role: AppUserRole;
  createdAtIso: string;
  tracking: EmployeeTrackingInfo;
  permissions: EmployeePermission[];
}

interface ClientTreatmentItem {
  id: string;
  name: string;
  note: string;
  createdAtIso: string;
  createdByEmail: string;
  priceEuro?: number;
  paymentMethod?: 'efectivo' | 'tarjeta' | 'bizum' | 'bono' | null;
}

interface ClientGiftVoucherLedgerEntry {
  id: string;
  type: 'issued' | 'redeemed' | 'refunded';
  amountEuro: number;
  createdAtIso: string;
  createdByEmail: string;
  concept: string;
  paymentMethod?: 'efectivo' | 'tarjeta' | 'bizum';
  reservationId?: string;
}

interface ClientGiftVoucherItem {
  id: string;
  initialAmountEuro: number;
  balanceEuro: number;
  issuedAtIso: string;
  issuedByEmail: string;
  paymentMethod: 'efectivo' | 'tarjeta' | 'bizum' | 'bono';
  giftedByName?: string;
  note?: string;
  ledger: ClientGiftVoucherLedgerEntry[];
}

type PaymentOperationType =
  | 'stock_sale'
  | 'client_pack_payment'
  | 'reservation_payment'
  | 'gift_voucher_sale'
  | 'gift_voucher_refund'
  | 'expense';

const normalizePaymentOperationType = (value: unknown): PaymentOperationType =>
  value === 'stock_sale' ||
  value === 'reservation_payment' ||
  value === 'gift_voucher_sale' ||
  value === 'gift_voucher_refund' ||
  value === 'expense'
    ? value
    : 'client_pack_payment';

interface ClientAppointmentNoteItem {
  id: string;
  text: string;
  dateIso: string;
  startTime: string;
  appointmentTypeName: string;
  reservationId: string;
  createdAtIso: string;
  createdByEmail: string;
}

interface DailyPaymentSummaryItem {
  dateIso: string;
  efectivo: number;
  tarjeta: number;
  bizum: number;
  total: number;
  updatedAtIso: string;
  operationDetails: PaymentOperationDetail[];
}

interface PaymentOperationDetail {
  id: string;
  operationType: PaymentOperationType;
  concept: string;
  amount: number;
  paymentMethod: 'efectivo' | 'tarjeta' | 'bizum';
  paymentBreakdown?: Array<{ method: 'efectivo' | 'tarjeta' | 'bizum'; amount: number }>;
  paymentType?: 'signal' | 'final' | 'stock' | 'client_treatment';
  voucherAmountEuro?: number;
  totalCoveredAmountEuro?: number;
  voucherPayments?: Array<{ voucherId: string; amountEuro: number; clientName?: string }>;
  clientCardId?: string;
  clientName?: string;
  reservationId?: string;
  reservationDateIso?: string;
  reservationStartTime?: string;
  appointmentTypeName?: string;
  lineItems?: Array<{
    kind: 'service' | 'stock' | 'other';
    name: string;
    quantity: number;
    unitPriceEuro: number;
    amount: number;
  }>;
  performedByEmail: string;
  createdAtIso: string;
  discount?: DiscountMetadata | null;
}

interface ClientCardItem {
  id: string;
  fullName: string;
  email: string;
  phone: string;
  birthDateIso?: string;
  notes: string;
  createdAtIso: string;
  createdByEmail: string;
  treatments: ClientTreatmentItem[];
  giftVouchers?: ClientGiftVoucherItem[];
  appointmentNotes?: ClientAppointmentNoteItem[];
  passwordHash?: string;
  hasAviso?: boolean;
}

interface StockProductItem {
  id: string;
  productName: string;
  brand: string;
  quantity: number;
  price: number;
  color: string;
  isSellable: boolean;
  createdAtIso: string;
  createdByEmail: string;
}

interface StockMovementItem {
  id: string;
  productId: string;
  productName: string;
  type: 'alta' | 'baja';
  quantity: number;
  reason: 'alta_producto' | 'ajuste' | 'venta' | 'reserva' | 'baja_producto';
  previousQuantity: number;
  nextQuantity: number;
  performedByEmail: string;
  createdAtIso: string;
}

interface StockSaleHistoryItem {
  id: string;
  productId: string;
  productName: string;
  clientCardId?: string;
  soldUnits: number;
  unitPrice: number;
  totalAmount: number;
  paymentMethod: 'efectivo' | 'tarjeta' | 'bizum' | 'bono';
  soldByEmail: string;
  soldAtIso: string;
}

interface ReservationServiceMetaItem {
  id: string;
  type: 'pack' | 'treatment';
  name: string;
  quantity: number;
  durationMinutes: number;
  unitPriceEuro: number;
  requiresReservationSignal: boolean;
}

interface ReservationStockMetaItem {
  id: string;
  productId: string;
  productName: string;
  quantity: number;
  unitPriceEuro: number;
}

interface ReservationMetaPayload {
  version: 1;
  linkedClientId?: string;
  discount?: DiscountMetadata | null;
  services: ReservationServiceMetaItem[];
  stock: ReservationStockMetaItem[];
  paymentSummary?: {
    paidItemIds: string[];
    paidItems: Array<{
      id: string;
      label: string;
      amountEuro: number;
    }>;
    splitPayments: Array<{
      method: 'efectivo' | 'tarjeta' | 'bizum';
      amount: number;
    }>;
    giftVoucherPayments?: Array<{ voucherId: string; amountEuro: number }>;
    finalPaymentMethod: 'efectivo' | 'tarjeta' | 'bizum' | null;
    finalPaymentAmountEuro: number;
    registeredAtIso: string;
    registeredByEmail?: string;
    discount?: DiscountMetadata | null;
  };
}

interface CierreCajaItem {
  id: string;
  fechaIso: string;
  efectivo: number;
  tarjeta: number;
  bizum: number;
  total: number;
  notas: string;
  registradoPorEmail: string;
  createdAtIso: string;
  // preparado para integración con servicio fiscal externo (ej. Verifactu / API del SII)
  enviadoAlServicioFiscal: boolean;
  idServicioFiscal: string;
  operationDetails: PaymentOperationDetail[];
}

const usersByEmail = new Map<string, AppUser>();
const usersByUsername = new Map<string, AppUser>();
const clientCardsById = new Map<string, ClientCardItem>();
const stockProductsById = new Map<string, StockProductItem>();
const stockMovementsById = new Map<string, StockMovementItem>();
const stockSalesById = new Map<string, StockSaleHistoryItem>();
const cierreCajaById = new Map<string, CierreCajaItem>();
const dailyPaymentsByDateIso = new Map<string, DailyPaymentSummaryItem>();
const clientRecoveryTokens = new Map<string, { email: string; expiresAt: number }>();
let authSeeded = false;
const maxEmployeeTrackingHistoryItems = 180;
const runtimeDataDir = join(process.cwd(), '.runtime-data');
const usersBackupFilePath = join(runtimeDataDir, 'users.json');
const clientCardsBackupFilePath = join(runtimeDataDir, 'client-cards.json');
const stockProductsBackupFilePath = join(runtimeDataDir, 'stock-products.json');
const stockMovementsBackupFilePath = join(runtimeDataDir, 'stock-movements.json');
const stockSalesBackupFilePath = join(runtimeDataDir, 'stock-sales.json');
const cierreCajaBackupFilePath = join(runtimeDataDir, 'cierre-caja.json');
const dailyPaymentsBackupFilePath = join(runtimeDataDir, 'daily-payments.json');
const promoCodesBackupFilePath = join(runtimeDataDir, 'promo-codes.json');

interface PromoCodeRecord {
  id: string;
  code: string;
  type: 'percentage' | 'fixed';
  amount: number;
  startsAtIso?: string;
  endsAtIso?: string;
  usageLimit?: number;
  usageCount: number;
  reason?: string;
  active: boolean;
  createdAtIso: string;
  updatedAtIso: string;
}

const promoCodesByCode = new Map<string, PromoCodeRecord>();
let promoCodesLoaded = false;
let promoCodesPool: ReturnType<typeof getDatabasePoolForIntegrations> = null;
const normalizePromoCode = (value: unknown): string => `${value ?? ''}`.trim().toUpperCase();
const normalizePromoRecord = (value: Partial<PromoCodeRecord>): PromoCodeRecord | null => {
  const code = normalizePromoCode(value.code);
  const type = value.type === 'percentage' || value.type === 'fixed' ? value.type : null;
  const amount = Number(value.amount);
  const normalizeDate = (raw: unknown, endOfDay = false): string | undefined => {
    if (!raw) return undefined;
    const rawValue = `${raw}`.trim();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(rawValue)
      ? new Date(`${rawValue}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`)
      : new Date(rawValue);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  };
  const startsAtIso = normalizeDate(value.startsAtIso);
  const endsAtIso = normalizeDate(value.endsAtIso, true);
  if ((value.startsAtIso && !startsAtIso) || (value.endsAtIso && !endsAtIso)) return null;
  if (!code || !type || !Number.isFinite(amount) || amount <= 0 ||
      (type === 'percentage' && amount > 100)) return null;
  return {
    id: `${value.id ?? randomBytes(8).toString('hex')}`,
    code,
    type,
    amount: Number(amount.toFixed(2)),
    startsAtIso,
    endsAtIso,
    usageLimit: Number.isFinite(Number(value.usageLimit)) && Number(value.usageLimit) > 0
      ? Math.floor(Number(value.usageLimit)) : undefined,
    usageCount: Math.max(0, Math.floor(Number(value.usageCount) || 0)),
    reason: `${value.reason ?? ''}`.trim().slice(0, 200) || undefined,
    active: value.active !== false,
    createdAtIso: value.createdAtIso || new Date().toISOString(),
    updatedAtIso: value.updatedAtIso || new Date().toISOString(),
  };
};
const ensurePromoCodesSchema = async (
  pool: NonNullable<ReturnType<typeof getDatabasePoolForIntegrations>>,
): Promise<void> => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS promo_codes (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK (type IN ('percentage', 'fixed')),
      amount NUMERIC(12, 2) NOT NULL,
      starts_at TIMESTAMPTZ NULL,
      ends_at TIMESTAMPTZ NULL,
      usage_limit INTEGER NULL,
      usage_count INTEGER NOT NULL DEFAULT 0,
      reason TEXT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    )
  `);
};

const ensurePromoCodesLoaded = async (): Promise<void> => {
  if (promoCodesLoaded) return;

  const pool = getDatabasePoolForIntegrations();
  if (pool) {
    try {
      await ensurePromoCodesSchema(pool);
      promoCodesPool = pool;
      const result = await pool.query<{
        id: string;
        code: string;
        type: 'percentage' | 'fixed';
        amount: number | string;
        starts_at: Date | string | null;
        ends_at: Date | string | null;
        usage_limit: number | null;
        usage_count: number;
        reason: string | null;
        active: boolean;
        created_at: Date | string;
        updated_at: Date | string;
      }>('SELECT * FROM promo_codes');

      result.rows.forEach((row) => {
        const promo = normalizePromoRecord({
          id: row.id,
          code: row.code,
          type: row.type,
          amount: Number(row.amount),
          startsAtIso: row.starts_at ? new Date(row.starts_at).toISOString() : undefined,
          endsAtIso: row.ends_at ? new Date(row.ends_at).toISOString() : undefined,
          usageLimit: row.usage_limit ?? undefined,
          usageCount: row.usage_count,
          reason: row.reason ?? undefined,
          active: row.active,
          createdAtIso: new Date(row.created_at).toISOString(),
          updatedAtIso: new Date(row.updated_at).toISOString(),
        });
        if (promo) promoCodesByCode.set(promo.code, promo);
      });
    } catch (error) {
      promoCodesPool = null;
      console.warn('No se pudieron cargar los códigos promocionales desde PostgreSQL:', error);
    }
  }

  try {
    const parsed = JSON.parse(await readFile(promoCodesBackupFilePath, 'utf8')) as unknown;
    if (Array.isArray(parsed)) {
      parsed.forEach((item) => {
        const promo = normalizePromoRecord(item as Partial<PromoCodeRecord>);
        if (promo && !promoCodesByCode.has(promo.code)) promoCodesByCode.set(promo.code, promo);
      });
    }
  } catch {
    // El archivo local es opcional; PostgreSQL es la persistencia principal cuando está disponible.
  }

  promoCodesLoaded = true;
  if (promoCodesPool && promoCodesByCode.size > 0) {
    await persistPromoCodes();
  }
};
const persistPromoCodes = async (): Promise<void> => {
  await ensureRuntimeDataDir();
  await writeFile(promoCodesBackupFilePath, JSON.stringify(Array.from(promoCodesByCode.values()), null, 2), 'utf8');
  if (!promoCodesPool) return;

  await ensurePromoCodesSchema(promoCodesPool);
  for (const promo of promoCodesByCode.values()) {
    await promoCodesPool.query(
      `INSERT INTO promo_codes
        (id, code, type, amount, starts_at, ends_at, usage_limit, usage_count, reason, active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (code) DO UPDATE SET
         id = EXCLUDED.id,
         type = EXCLUDED.type,
         amount = EXCLUDED.amount,
         starts_at = EXCLUDED.starts_at,
         ends_at = EXCLUDED.ends_at,
         usage_limit = EXCLUDED.usage_limit,
         usage_count = EXCLUDED.usage_count,
         reason = EXCLUDED.reason,
         active = EXCLUDED.active,
         updated_at = EXCLUDED.updated_at`,
      [
        promo.id,
        promo.code,
        promo.type,
        promo.amount,
        promo.startsAtIso ?? null,
        promo.endsAtIso ?? null,
        promo.usageLimit ?? null,
        promo.usageCount,
        promo.reason ?? null,
        promo.active,
        promo.createdAtIso,
        promo.updatedAtIso,
      ],
    );
  }
};
const validatePromoCode = async (rawCode: unknown, originalAmountEuro: number): Promise<
  { ok: true; discount: DiscountMetadata; promo: PromoCodeRecord } |
  { ok: false; error: string }
> => {
  await ensurePromoCodesLoaded();
  const code = normalizePromoCode(rawCode);
  const promo = promoCodesByCode.get(code);
  const now = Date.now();
  if (!promo || !promo.active || (promo.startsAtIso && now < new Date(promo.startsAtIso).getTime()) ||
      (promo.endsAtIso && now > new Date(promo.endsAtIso).getTime()) ||
      (promo.usageLimit !== undefined && promo.usageCount >= promo.usageLimit)) {
    return { ok: false, error: 'El código promocional no es válido o ha caducado.' };
  }
  const original = Math.max(0, Number(originalAmountEuro) || 0);
  const discountAmount = Math.min(original, promo.type === 'percentage'
    ? original * promo.amount / 100 : promo.amount);
  return {
    ok: true,
    promo,
    discount: {
      type: promo.type,
      amount: Number(discountAmount.toFixed(2)),
      originalAmountEuro: Number(original.toFixed(2)),
      finalAmountEuro: Number((original - discountAmount).toFixed(2)),
      reason: promo.reason,
      code: promo.code,
    },
  };
};

const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

const buildReservationEmailHtml = (data: {
  customerName: string;
  appointmentTypeName: string;
  provisionalHoldHours?: number;
  dateIso: string;
  time: string;
  establishmentAddress: string;
  establishmentPhone: string;
  bizumPhone: string;
  observaciones?: string;
}): string => {
  const customerName = escapeHtml(data.customerName);
  const appointmentTypeName = escapeHtml(data.appointmentTypeName);
  const dateIso = escapeHtml(data.dateIso);
  const time = escapeHtml(data.time);
  const establishmentAddress = escapeHtml(data.establishmentAddress);
  const establishmentPhone = escapeHtml(data.establishmentPhone);
  const bizumPhone = escapeHtml(data.bizumPhone);
  const provisionalHoldHours = data.provisionalHoldHours ?? 0;
  const provisionalNotice =
    provisionalHoldHours > 0
      ? `<tr><td style="padding:14px 16px;font-size:14px;"><strong>Señal obligatoria</strong><br><span style="color:#7a675d;">Es obligatorio abonar una señal para este servicio. La franja queda marcada como ocupada de forma provisional durante ${provisionalHoldHours} horas hasta que se confirme la señal.</span></td></tr>`
      : '';
  const observaciones = data.observaciones ? escapeHtml(data.observaciones) : '';
  const observacionesRow = observaciones
    ? `<tr><td style="padding:14px 16px;font-size:14px;"><strong>Observaciones</strong><br><span style="color:#7a675d;">${observaciones}</span></td></tr>`
    : '';

  return `
    <div style="background:#fcf3ea;padding:24px;font-family:Inter,Segoe UI,Roboto,Arial,sans-serif;color:#3b2f2a;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;background:#fff9f4;border-radius:16px;overflow:hidden;border:1px solid #e8d8c9;">
        <tr>
          <td style="background:linear-gradient(135deg,#c97b63 0%,#d9a441 100%);padding:24px;">
            <p style="margin:0 0 6px;color:#fff6ee;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;">Arena Studio</p>
            <h1 style="margin:0;color:#ffffff;font-size:22px;line-height:1.25;">Confirmación de tu cita</h1>
          </td>
        </tr>
        <tr>
          <td style="padding:24px;">
            <p style="margin:0 0 14px;font-size:16px;line-height:1.45;">Hola <strong>${customerName}</strong>,</p>
            <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#7a675d;">Tu reserva se ha registrado correctamente. Aquí tienes todos los detalles:</p>

            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e8d8c9;border-radius:12px;overflow:hidden;background:#fff4eb;margin-bottom:16px;">
              <tr>
                <td style="padding:14px 16px;border-bottom:1px solid #e8d8c9;font-size:14px;"><strong>Servicio</strong><br><span style="color:#7a675d;">${appointmentTypeName}</span></td>
              </tr>
              ${provisionalNotice}
              <tr>
                <td style="padding:14px 16px;border-bottom:1px solid #e8d8c9;font-size:14px;"><strong>Fecha</strong><br><span style="color:#7a675d;">${dateIso}</span></td>
              </tr>
              <tr>
                <td style="padding:14px 16px;border-bottom:1px solid #e8d8c9;font-size:14px;"><strong>Hora</strong><br><span style="color:#7a675d;">${time}</span></td>
              </tr>
              <tr>
                <td style="padding:14px 16px;font-size:14px;"><strong>Teléfono de contacto</strong><br><span style="color:#7a675d;">${establishmentPhone}</span></td>
              </tr>
              ${observacionesRow}
            </table>

            <h2 style="margin:0 0 10px;font-size:16px;color:#3b2f2a;">Datos del establecimiento</h2>
            <p style="margin:0 0 4px;font-size:14px;line-height:1.5;color:#7a675d;"><strong>Dirección:</strong> ${establishmentAddress}</p>
            <p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#7a675d;"><strong>Teléfono:</strong> ${establishmentPhone}</p>
            <p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#7a675d;"><strong>WhatsApp:</strong> ${bizumPhone}</p>

            <p style="margin:0;font-size:14px;line-height:1.6;color:#7a675d;">Gracias por confiar en Arena Studio. ¡Te esperamos!</p>
          </td>
        </tr>
      </table>
    </div>
  `;
};

const buildAlertCoveredEmailHtml = (data: {
  customerName: string;
  appointmentTypeName: string;
  dateIso: string;
  startTime: string;
}): string => {
  const customerName = escapeHtml(data.customerName);
  const appointmentTypeName = escapeHtml(data.appointmentTypeName);
  const dateIso = escapeHtml(data.dateIso);
  const startTime = escapeHtml(data.startTime);

  return `
    <div style="background:#fcf3ea;padding:24px;font-family:Inter,Segoe UI,Roboto,Arial,sans-serif;color:#3b2f2a;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;background:#fff9f4;border-radius:16px;overflow:hidden;border:1px solid #e8d8c9;">
        <tr>
          <td style="background:linear-gradient(135deg,#c97b63 0%,#d9a441 100%);padding:24px;">
            <p style="margin:0 0 6px;color:#fff6ee;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;">Arena Studio</p>
            <h1 style="margin:0;color:#ffffff;font-size:22px;line-height:1.25;">Hueco completado</h1>
          </td>
        </tr>
        <tr>
          <td style="padding:24px;">
            <p style="margin:0 0 14px;font-size:16px;line-height:1.45;">Hola <strong>${customerName}</strong>,</p>
            <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#7a675d;">Lo sentimos, el hueco que solicitaste en la alerta ha sido completado por otro cliente:</p>

            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e8d8c9;border-radius:12px;overflow:hidden;background:#fff4eb;margin-bottom:16px;">
              <tr>
                <td style="padding:14px 16px;border-bottom:1px solid #e8d8c9;font-size:14px;"><strong>Servicio</strong><br><span style="color:#7a675d;">${appointmentTypeName}</span></td>
              </tr>
              <tr>
                <td style="padding:14px 16px;border-bottom:1px solid #e8d8c9;font-size:14px;"><strong>Fecha</strong><br><span style="color:#7a675d;">${dateIso}</span></td>
              </tr>
              <tr>
                <td style="padding:14px 16px;font-size:14px;"><strong>Hora</strong><br><span style="color:#7a675d;">${startTime}</span></td>
              </tr>
            </table>

            <p style="margin:0;font-size:14px;line-height:1.6;color:#7a675d;">Te recomendamos crear una nueva alerta para otro hueco disponible si lo deseas.</p>
          </td>
        </tr>
      </table>
    </div>
  `;
};

const buildAlertFreedEmailHtml = (data: {
  customerName: string;
  appointmentTypeName: string;
  dateIso: string;
  startTime: string;
  bookingUrl?: string;
}): string => {
  const customerName = escapeHtml(data.customerName);
  const appointmentTypeName = escapeHtml(data.appointmentTypeName);
  const dateIso = escapeHtml(data.dateIso);
  const startTime = escapeHtml(data.startTime);
  const bookingUrl = data.bookingUrl ? escapeHtml(data.bookingUrl) : '';

  return `
    <div style="background:#fcf3ea;padding:24px;font-family:Inter,Segoe UI,Roboto,Arial,sans-serif;color:#3b2f2a;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;background:#fff9f4;border-radius:16px;overflow:hidden;border:1px solid #e8d8c9;">
        <tr>
          <td style="background:linear-gradient(135deg,#7e9f7d 0%,#90c8b1 100%);padding:24px;">
            <p style="margin:0 0 6px;color:#fff6ee;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;">Arena Studio</p>
            <h1 style="margin:0;color:#ffffff;font-size:22px;line-height:1.25;">¡Hueco disponible!</h1>
          </td>
        </tr>
        <tr>
          <td style="padding:24px;">
            <p style="margin:0 0 14px;font-size:16px;line-height:1.45;">Hola <strong>${customerName}</strong>,</p>
            <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#7a675d;">Se ha liberado el hueco que tenías en alerta:</p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e8d8c9;border-radius:12px;overflow:hidden;background:#fff4eb;margin-bottom:16px;">
              <tr>
                <td style="padding:14px 16px;border-bottom:1px solid #e8d8c9;font-size:14px;"><strong>Servicio</strong><br><span style="color:#7a675d;">${appointmentTypeName}</span></td>
              </tr>
              <tr>
                <td style="padding:14px 16px;border-bottom:1px solid #e8d8c9;font-size:14px;"><strong>Fecha</strong><br><span style="color:#7a675d;">${dateIso}</span></td>
              </tr>
              <tr>
                <td style="padding:14px 16px;font-size:14px;"><strong>Hora</strong><br><span style="color:#7a675d;">${startTime}</span></td>
              </tr>
            </table>
            <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#7a675d;">Reserva cuanto antes para asegurarlo.</p>
            ${
              bookingUrl
                ? `<a href="${bookingUrl}" style="display:inline-block;padding:12px 18px;border-radius:999px;background:#7e9f7d;color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;">Ir al calendario de reservas</a>`
                : ''
            }
          </td>
        </tr>
      </table>
    </div>
  `;
};

const buildReservationRejectedEmailHtml = (data: {
  customerName: string;
  appointmentTypeName: string;
  dateIso: string;
  startTime: string;
  establishmentPhone: string;
  websiteUrl: string;
}): string => {
  const customerName = escapeHtml(data.customerName);
  const appointmentTypeName = escapeHtml(data.appointmentTypeName);
  const dateIso = escapeHtml(data.dateIso);
  const startTime = escapeHtml(data.startTime);
  const establishmentPhone = escapeHtml(data.establishmentPhone);
  const websiteUrl = escapeHtml(data.websiteUrl);

  return `
    <div style="background:#fcf3ea;padding:24px;font-family:Inter,Segoe UI,Roboto,Arial,sans-serif;color:#3b2f2a;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;background:#fff9f4;border-radius:16px;overflow:hidden;border:1px solid #e8d8c9;">
        <tr>
          <td style="background:linear-gradient(135deg,#b86a6a 0%,#d98b73 100%);padding:24px;">
            <p style="margin:0 0 6px;color:#fff6ee;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;">Arena Studio</p>
            <h1 style="margin:0;color:#ffffff;font-size:22px;line-height:1.25;">Tu reserva no ha podido ser confirmada</h1>
          </td>
        </tr>
        <tr>
          <td style="padding:24px;">
            <p style="margin:0 0 14px;font-size:16px;line-height:1.45;">Hola <strong>${customerName}</strong>,</p>
            <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#7a675d;">No hemos podido confirmar tu reserva para el siguiente hueco:</p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e8d8c9;border-radius:12px;overflow:hidden;background:#fff4eb;margin-bottom:16px;">
              <tr>
                <td style="padding:14px 16px;border-bottom:1px solid #e8d8c9;font-size:14px;"><strong>Servicio</strong><br><span style="color:#7a675d;">${appointmentTypeName}</span></td>
              </tr>
              <tr>
                <td style="padding:14px 16px;border-bottom:1px solid #e8d8c9;font-size:14px;"><strong>Fecha</strong><br><span style="color:#7a675d;">${dateIso}</span></td>
              </tr>
              <tr>
                <td style="padding:14px 16px;font-size:14px;"><strong>Hora</strong><br><span style="color:#7a675d;">${startTime}</span></td>
              </tr>
            </table>
           <p style="margin:0;font-size:14px;line-height:1.6;color:#7a675d;">Ponte en contacto con nosotros si quieres saber más información.</p>
            <p style="margin:0 0 10px;font-size:14px;line-height:1.6;color:#7a675d;"><strong>Teléfono de contacto:</strong> ${establishmentPhone}</p>
            <p style="margin:0 0 10px;font-size:14px;line-height:1.6;color:#7a675d;"><strong>Web:</strong> <a href="${websiteUrl}" style="color:#b86a6a;text-decoration:underline;">${websiteUrl}</a></p>
            
          </td>
        </tr>
      </table>
    </div>
  `;
};

const toBase64Url = (value: string): string => Buffer.from(value).toString('base64url');

const fromBase64Url = (value: string): string => Buffer.from(value, 'base64url').toString('utf8');

const signAdminMagicTokenValue = (value: string): string =>
  createHmac('sha256', adminMagicSecret).update(value).digest('base64url');

const signAuthTokenValue = (value: string): string =>
  createHmac('sha256', authSessionSecret).update(value).digest('base64url');

const createAdminMagicToken = (email: string, expiresAtMs: number): string => {
  const payload = toBase64Url(JSON.stringify({ email, exp: expiresAtMs }));
  const signature = signAdminMagicTokenValue(payload);

  return `${payload}.${signature}`;
};

const verifyAdminMagicToken = (token: string): { email: string; exp: number } | null => {
  const [payloadPart, signaturePart] = token.split('.');

  if (!payloadPart || !signaturePart || !adminMagicSecret) {
    return null;
  }

  const expectedSignature = signAdminMagicTokenValue(payloadPart);

  if (expectedSignature.length !== signaturePart.length) {
    return null;
  }

  const isValidSignature = timingSafeEqual(
    Buffer.from(expectedSignature),
    Buffer.from(signaturePart),
  );

  if (!isValidSignature) {
    return null;
  }

  try {
    const parsed = JSON.parse(fromBase64Url(payloadPart)) as { email?: unknown; exp?: unknown };

    if (typeof parsed.email !== 'string' || typeof parsed.exp !== 'number') {
      return null;
    }

    if (parsed.exp <= Date.now()) {
      return null;
    }

    return {
      email: parsed.email.toLowerCase(),
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
};

const getCookieValue = (cookieHeader: string | undefined, name: string): string | null => {
  if (!cookieHeader) {
    return null;
  }

  const cookie = cookieHeader
    .split(';')
    .map((item) => item.trim())
    .find((item) => item.startsWith(`${name}=`));

  if (!cookie) {
    return null;
  }

  return decodeURIComponent(cookie.slice(name.length + 1));
};

const hashPassword = (password: string): string => {
  const salt = randomBytes(16).toString('hex');
  const digest = scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${digest}`;
};

const verifyPassword = (password: string, encoded: string): boolean => {
  const [salt, digest] = encoded.split(':');

  if (!salt || !digest) {
    return false;
  }

  const computed = scryptSync(password, salt, 64);
  const expected = Buffer.from(digest, 'hex');

  if (computed.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(computed, expected);
};

const buildUserId = (): string => `user-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const buildClientCardId = (): string =>
  `client-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const buildClientTreatmentId = (): string =>
  `treat-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const buildClientAppointmentNoteId = (): string =>
  `anote-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const buildStockProductId = (): string =>
  `stock-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const buildStockSaleId = (): string =>
  `stock-sale-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const buildStockMovementId = (): string =>
  `stock-movement-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const recordStockMovement = (
  product: StockProductItem,
  previousQuantity: number,
  nextQuantity: number,
  reason: StockMovementItem['reason'],
  performedByEmail: string,
): void => {
  const quantity = Math.abs(nextQuantity - previousQuantity);

  if (quantity === 0 && reason !== 'alta_producto' && reason !== 'baja_producto') {
    return;
  }

  const movement: StockMovementItem = {
    id: buildStockMovementId(),
    productId: product.id,
    productName: product.productName,
    type: nextQuantity >= previousQuantity ? 'alta' : 'baja',
    quantity: quantity || Math.max(previousQuantity, nextQuantity),
    reason,
    previousQuantity,
    nextQuantity,
    performedByEmail,
    createdAtIso: new Date().toISOString(),
  };

  stockMovementsById.set(movement.id, movement);
  void persistStockMovementsToDisk();
};

const normalizeBirthDateIso = (value: unknown): string => {
  const raw = `${value ?? ''}`.trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return '';
  }

  const parsed = new Date(`${raw}T00:00:00.000Z`);

  if (Number.isNaN(parsed.getTime())) {
    return '';
  }

  if (parsed.toISOString().slice(0, 10) !== raw) {
    return '';
  }

  if (parsed.getTime() > Date.now()) {
    return '';
  }

  return raw;
};

const isFutureBirthDateIso = (value: unknown): boolean => {
  const raw = `${value ?? ''}`.trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return false;
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  return raw > todayIso;
};

const normalizeClientCard = (card: ClientCardItem): ClientCardItem => ({
  ...card,
  birthDateIso: normalizeBirthDateIso(card.birthDateIso),
  hasAviso: Boolean(card.hasAviso),
  giftVouchers: Array.isArray(card.giftVouchers)
    ? card.giftVouchers
        .map((voucher) => ({
          ...voucher,
          initialAmountEuro: Number(Math.max(0, Number(voucher.initialAmountEuro) || 0).toFixed(2)),
          balanceEuro: Number(Math.max(0, Number(voucher.balanceEuro) || 0).toFixed(2)),
          ledger: Array.isArray(voucher.ledger) ? voucher.ledger : [],
        }))
        .sort((a, b) => b.issuedAtIso.localeCompare(a.issuedAtIso))
    : [],
  treatments: (card.treatments ?? [])
    .slice()
    .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso)),
  appointmentNotes: (Array.isArray(card.appointmentNotes) ? card.appointmentNotes : [])
    .slice()
    .sort((a, b) => `${b.createdAtIso}`.localeCompare(`${a.createdAtIso}`)),
});

type ClientCardResponse = Omit<ClientCardItem, 'passwordHash'>;

const serializeClientCardForResponse = (card: ClientCardItem): ClientCardResponse => {
  const { passwordHash: _passwordHash, ...safeCard } = normalizeClientCard(card);
  return safeCard;
};

const normalizeClientGiftVouchers = (value: unknown): ClientGiftVoucherItem[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item): item is ClientGiftVoucherItem => !!item && typeof item === 'object')
    .map((voucher) => ({
      ...voucher,
      initialAmountEuro: Number(Math.max(0, Number(voucher.initialAmountEuro) || 0).toFixed(2)),
      balanceEuro: Number(Math.max(0, Number(voucher.balanceEuro) || 0).toFixed(2)),
      ledger: Array.isArray(voucher.ledger) ? voucher.ledger : [],
    }));
};

const clientGiftVoucherMutationQueues = new Map<string, Promise<void>>();

const mutateClientGiftVouchers = async <T>(
  clientId: string,
  update: (vouchers: ClientGiftVoucherItem[]) => { vouchers: ClientGiftVoucherItem[]; result: T },
): Promise<{ card: ClientCardItem; result: T }> => {
  const previous = clientGiftVoucherMutationQueues.get(clientId) ?? Promise.resolve();
  let releaseMutation!: () => void;
  const mutationGate = new Promise<void>((resolve) => {
    releaseMutation = resolve;
  });
  const queuedMutation = previous.then(() => mutationGate);
  clientGiftVoucherMutationQueues.set(clientId, queuedMutation);
  await previous;

  try {
    const applyUpdate = (rawVouchers: unknown[]) => update(normalizeClientGiftVouchers(rawVouchers));
    const persisted = await updateClientGiftVouchersInDb(clientId, applyUpdate);
    const currentCard = clientCardsById.get(clientId);
    if (!currentCard) {
      throw new Error('Ficha de clienta no encontrada.');
    }
    const mutationResult = persisted ?? applyUpdate(currentCard.giftVouchers ?? []);

    const updatedCard = normalizeClientCard({
      ...currentCard,
      giftVouchers: mutationResult.vouchers,
    });
    clientCardsById.set(clientId, updatedCard);
    void persistClientCardsToDisk();

    return {
      card: updatedCard,
      result: mutationResult.result,
    };
  } finally {
    releaseMutation();
    if (clientGiftVoucherMutationQueues.get(clientId) === queuedMutation) {
      clientGiftVoucherMutationQueues.delete(clientId);
    }
  }
};

const redeemClientGiftVoucher = async (
  clientId: string,
  voucherId: string,
  amountEuro: number,
  concept: string,
  createdByEmail: string,
  reservationId?: string,
): Promise<
  | { ok: true; card: ClientCardItem; voucher: ClientGiftVoucherItem }
  | { ok: false; reason: 'client-not-found' | 'voucher-not-found' | 'insufficient'; balanceEuro?: number }
> => {
  if (!clientCardsById.has(clientId)) {
    return { ok: false, reason: 'client-not-found' };
  }

  const safeAmount = Number(amountEuro.toFixed(2));
  const { card, result } = await mutateClientGiftVouchers<
    | { ok: true; voucher: ClientGiftVoucherItem }
    | { ok: false; reason: 'voucher-not-found' }
    | { ok: false; reason: 'insufficient'; balanceEuro: number }
  >(clientId, (vouchers) => {
    const index = vouchers.findIndex((item) => item.id === voucherId);
    if (index < 0) {
      return { vouchers, result: { ok: false as const, reason: 'voucher-not-found' as const } };
    }

    const voucher = vouchers[index];
    if (safeAmount > voucher.balanceEuro + 0.001) {
      return {
        vouchers,
        result: { ok: false as const, reason: 'insufficient' as const, balanceEuro: voucher.balanceEuro },
      };
    }

    const entry: ClientGiftVoucherLedgerEntry = {
      id: `mov-bono-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type: 'redeemed',
      amountEuro: safeAmount,
      createdAtIso: new Date().toISOString(),
      createdByEmail,
      concept: concept.slice(0, 180),
      reservationId,
    };
    const updatedVoucher = {
      ...voucher,
      balanceEuro: Number(Math.max(0, voucher.balanceEuro - safeAmount).toFixed(2)),
      ledger: [entry, ...voucher.ledger],
    };
    const nextVouchers = [...vouchers];
    nextVouchers[index] = updatedVoucher;
    return { vouchers: nextVouchers, result: { ok: true as const, voucher: updatedVoucher } };
  });

  return result.ok
    ? { ok: true, card, voucher: result.voucher }
    : { ...result, reason: result.reason };
};

const refundClientGiftVoucherRedemption = async (
  clientId: string,
  voucherId: string,
  amountEuro: number,
  concept: string,
  createdByEmail: string,
  reservationId?: string,
): Promise<void> => {
  await mutateClientGiftVouchers(clientId, (vouchers) => {
    const index = vouchers.findIndex((item) => item.id === voucherId);
    if (index < 0) {
      return { vouchers, result: undefined };
    }

    const voucher = vouchers[index];
    const safeAmount = Number(amountEuro.toFixed(2));
    const entry: ClientGiftVoucherLedgerEntry = {
      id: `mov-bono-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type: 'refunded',
      amountEuro: safeAmount,
      createdAtIso: new Date().toISOString(),
      createdByEmail,
      concept: `Reintegro: ${concept}`.slice(0, 180),
      reservationId,
    };
    const nextVouchers = [...vouchers];
    nextVouchers[index] = {
      ...voucher,
      balanceEuro: Number((voucher.balanceEuro + safeAmount).toFixed(2)),
      ledger: [entry, ...voucher.ledger],
    };
    return { vouchers: nextVouchers, result: undefined };
  });
};

// Devuelve al bono lo canjeado en una cita cancelada y lo deja reflejado en la caja del día (sin tocar efectivo/tarjeta/bizum).
const refundReservationGiftVoucherRedemptions = async (
  reservation: {
    id: string;
    customerName: string;
    appointmentTypeName: string;
    dateIso: string;
    startTime: string;
  },
  performedByEmail: string,
  reasonLabel: string,
): Promise<number> => {
  const todayIso = new Date().toISOString().slice(0, 10);
  let refundedTotal = 0;

  for (const card of Array.from(clientCardsById.values())) {
    for (const voucher of card.giftVouchers ?? []) {
      const pendingAmount = Number(
        voucher.ledger
          .filter((entry) => entry.reservationId === reservation.id)
          .reduce((sum, entry) => {
            if (entry.type === 'redeemed') {
              return sum + entry.amountEuro;
            }
            if (entry.type === 'refunded') {
              return sum - entry.amountEuro;
            }
            return sum;
          }, 0)
          .toFixed(2),
      );

      if (pendingAmount <= 0) {
        continue;
      }

      await refundClientGiftVoucherRedemption(
        card.id,
        voucher.id,
        pendingAmount,
        `Cita ${reservation.appointmentTypeName} (${reservation.dateIso} ${reservation.startTime}) ${reasonLabel}`,
        performedByEmail,
        reservation.id,
      );

      addPaymentToDailySummary(todayIso, 'efectivo', 0, {
        operationType: 'gift_voucher_refund',
        concept: `Reintegro a bono regalo: ${reservation.customerName} · ${reservation.appointmentTypeName} · ${reservation.dateIso} ${reservation.startTime} · Cita ${reasonLabel}`,
        performedByEmail,
        clientCardId: card.id,
        clientName: card.fullName,
        reservationId: reservation.id,
        reservationDateIso: reservation.dateIso,
        reservationStartTime: reservation.startTime,
        appointmentTypeName: reservation.appointmentTypeName,
        voucherAmountEuro: pendingAmount,
        totalCoveredAmountEuro: 0,
        voucherPayments: [
          { voucherId: voucher.id, amountEuro: pendingAmount, clientName: card.fullName },
        ],
        paymentBreakdown: [],
      });

      refundedTotal = Number((refundedTotal + pendingAmount).toFixed(2));
    }
  }

  return refundedTotal;
};

const normalizeStockProduct = (product: StockProductItem): StockProductItem => {
  const normalizedQuantity = Number.isFinite(product.quantity)
    ? Math.max(0, Math.floor(product.quantity))
    : 0;
  const normalizedPrice = Number.isFinite(product.price) ? Math.max(0, product.price) : 0;

  return {
    ...product,
    productName: `${product.productName ?? ''}`.trim().slice(0, 120),
    brand: `${product.brand ?? ''}`.trim().slice(0, 80),
    color: `${product.color ?? ''}`.trim().slice(0, 40),
    quantity: normalizedQuantity,
    price: Number(normalizedPrice.toFixed(2)),
    isSellable: Boolean(product.isSellable),
  };
};

const normalizeStockSale = (sale: StockSaleHistoryItem): StockSaleHistoryItem => {
  const soldUnits = Number.isFinite(sale.soldUnits) ? Math.max(1, Math.floor(sale.soldUnits)) : 1;
  const unitPrice = Number.isFinite(sale.unitPrice) ? Math.max(0, sale.unitPrice) : 0;
  const totalAmount = Number.isFinite(sale.totalAmount)
    ? Math.max(0, sale.totalAmount)
    : unitPrice * soldUnits;

  return {
    ...sale,
    productId: `${sale.productId ?? ''}`.trim(),
    productName: `${sale.productName ?? ''}`.trim().slice(0, 120),
    clientCardId: `${sale.clientCardId ?? ''}`.trim() || undefined,
    soldUnits,
    unitPrice: Number(unitPrice.toFixed(2)),
    totalAmount: Number(totalAmount.toFixed(2)),
    paymentMethod:
      sale.paymentMethod === 'tarjeta' || sale.paymentMethod === 'bizum' || sale.paymentMethod === 'bono'
        ? sale.paymentMethod
        : 'efectivo',
    soldByEmail: `${sale.soldByEmail ?? ''}`.toLowerCase().trim(),
    soldAtIso: `${sale.soldAtIso ?? new Date().toISOString()}`,
  };
};

const RESERVATION_META_MARKER = '[arena-meta]';

const parseReservationMetaFromComments = (
  additionalCommentsRaw: string | null | undefined,
): {
  plainComments: string;
  meta: ReservationMetaPayload | null;
} => {
  const raw = `${additionalCommentsRaw ?? ''}`;
  const markerIndex = raw.lastIndexOf(RESERVATION_META_MARKER);

  if (markerIndex < 0) {
    return {
      plainComments: raw.trim(),
      meta: null,
    };
  }

  const plainComments = raw.slice(0, markerIndex).trim();
  const encodedMeta = raw.slice(markerIndex + RESERVATION_META_MARKER.length).trim();

  if (!encodedMeta) {
    return {
      plainComments,
      meta: null,
    };
  }

  try {
    const parsed = JSON.parse(decodeURIComponent(encodedMeta)) as Partial<ReservationMetaPayload>;
    const services = Array.isArray(parsed.services)
      ? parsed.services
          .map((item) => ({
            id: `${item.id ?? ''}`.trim() || `svc-${Math.random().toString(36).slice(2, 8)}`,
            type: (item.type === 'treatment' ? 'treatment' : 'pack') as 'pack' | 'treatment',
            name: `${item.name ?? ''}`.trim(),
            quantity: Math.max(1, Math.floor(Number(item.quantity ?? 1) || 1)),
            durationMinutes: Math.max(0, Math.floor(Number(item.durationMinutes ?? 0) || 0)),
            unitPriceEuro: Math.max(0, Number(item.unitPriceEuro ?? 0) || 0),
            requiresReservationSignal: Boolean(item.requiresReservationSignal),
          }))
          .filter((item) => item.name)
      : [];
    const stock = Array.isArray(parsed.stock)
      ? parsed.stock
          .map((item) => ({
            id: `${item.id ?? ''}`.trim() || `stk-${Math.random().toString(36).slice(2, 8)}`,
            productId: `${item.productId ?? ''}`.trim(),
            productName: `${item.productName ?? ''}`.trim(),
            quantity: Math.max(1, Math.floor(Number(item.quantity ?? 1) || 1)),
            unitPriceEuro: Math.max(0, Number(item.unitPriceEuro ?? 0) || 0),
          }))
          .filter((item) => item.productId && item.productName)
      : [];

    const paymentSummaryRaw =
      parsed.paymentSummary && typeof parsed.paymentSummary === 'object'
        ? parsed.paymentSummary
        : null;
    const paidItemIds = Array.isArray(paymentSummaryRaw?.paidItemIds)
      ? paymentSummaryRaw.paidItemIds.map((item) => `${item ?? ''}`.trim()).filter(Boolean)
      : [];
    const paidItems = Array.isArray(paymentSummaryRaw?.paidItems)
      ? paymentSummaryRaw.paidItems
          .map((item) => ({
            id: `${item?.id ?? ''}`.trim(),
            label: `${item?.label ?? ''}`.trim(),
            amountEuro: Math.max(0, Number(item?.amountEuro ?? 0) || 0),
          }))
          .filter((item) => item.id && item.label)
      : [];
    const splitPayments = Array.isArray(paymentSummaryRaw?.splitPayments)
      ? paymentSummaryRaw.splitPayments
          .map((entry) => {
            const method = `${entry?.method ?? ''}`.trim();
            const amount = Number(entry?.amount ?? NaN);

            if (!['efectivo', 'tarjeta', 'bizum'].includes(method)) {
              return null;
            }

            if (!Number.isFinite(amount) || amount < 0) {
              return null;
            }

            return {
              method: method as 'efectivo' | 'tarjeta' | 'bizum',
              amount: Number(amount.toFixed(2)),
            };
          })
          .filter(
            (
              entry,
            ): entry is {
              method: 'efectivo' | 'tarjeta' | 'bizum';
              amount: number;
            } => !!entry,
          )
      : [];
    const giftVoucherPayments = Array.isArray(paymentSummaryRaw?.giftVoucherPayments)
      ? paymentSummaryRaw.giftVoucherPayments
          .map((entry) => ({
            voucherId: `${entry?.voucherId ?? ''}`.trim(),
            amountEuro: Number(Math.max(0, Number(entry?.amountEuro) || 0).toFixed(2)),
          }))
          .filter((entry) => entry.voucherId && entry.amountEuro > 0)
      : [];
    const finalPaymentMethodRaw = `${paymentSummaryRaw?.finalPaymentMethod ?? ''}`.trim();
    const finalPaymentMethod =
      finalPaymentMethodRaw === 'efectivo' ||
      finalPaymentMethodRaw === 'tarjeta' ||
      finalPaymentMethodRaw === 'bizum'
        ? finalPaymentMethodRaw
        : null;
    const finalPaymentAmountEuro = Math.max(
      0,
      Number(paymentSummaryRaw?.finalPaymentAmountEuro ?? 0) || 0,
    );
    const registeredAtIsoRaw = `${paymentSummaryRaw?.registeredAtIso ?? ''}`.trim();
    const registeredAtIso =
      /^\d{4}-\d{2}-\d{2}T/.test(registeredAtIsoRaw) &&
      Number.isFinite(new Date(registeredAtIsoRaw).getTime())
        ? registeredAtIsoRaw
        : '';
    const registeredByEmail = `${paymentSummaryRaw?.registeredByEmail ?? ''}`.trim().toLowerCase();

    const hasAnyItem = services.length > 0 || stock.length > 0;

    return {
      plainComments,
      meta: hasAnyItem
        ? {
            version: 1,
            linkedClientId: `${parsed.linkedClientId ?? ''}`.trim() || undefined,
            discount: normalizeDiscountMetadata(parsed.discount),
            services,
            stock,
            paymentSummary: registeredAtIso
              ? {
                  paidItemIds,
                  paidItems,
                  splitPayments,
                  giftVoucherPayments,
                  finalPaymentMethod,
                  finalPaymentAmountEuro: Number(finalPaymentAmountEuro.toFixed(2)),
                  registeredAtIso,
                  registeredByEmail: registeredByEmail || undefined,
                  discount: normalizeDiscountMetadata(paymentSummaryRaw?.discount),
                }
              : undefined,
          }
        : null,
    };
  } catch {
    return {
      plainComments,
      meta: null,
    };
  }
};

const composeReservationCommentsWithMeta = (
  plainCommentsRaw: string,
  meta: ReservationMetaPayload | null,
): string => {
  const plainComments = `${plainCommentsRaw ?? ''}`.trim().slice(0, 500);

  if (!meta) {
    return plainComments;
  }

  const encoded = encodeURIComponent(JSON.stringify(meta));
  return plainComments
    ? `${plainComments}\n${RESERVATION_META_MARKER}${encoded}`
    : `${RESERVATION_META_MARKER}${encoded}`;
};

const buildDefaultReservationMeta = (data: {
  appointmentTypeName: string;
  durationMinutes: number;
  requiresReservationSignal: boolean;
  linkedClientId?: string;
}): ReservationMetaPayload => ({
  version: 1,
  linkedClientId: data.linkedClientId,
  services: [
    {
      id: 'svc-main',
      type: 'pack',
      name: data.appointmentTypeName,
      quantity: 1,
      durationMinutes: Math.max(0, Math.floor(data.durationMinutes)),
      unitPriceEuro: Math.max(0, Number(getPackPriceByName(data.appointmentTypeName) || 0)),
      requiresReservationSignal: data.requiresReservationSignal,
    },
  ],
  stock: [],
});

const getReservationMetaSummary = (
  meta: ReservationMetaPayload,
): {
  appointmentTypeName: string;
  durationMinutes: number;
  requiresReservationSignal: boolean;
  totalAmountEuro: number;
} => {
  const serviceParts = meta.services.flatMap((item) =>
    Array.from({ length: Math.max(1, item.quantity) }, () => item.name),
  );
  const appointmentTypeName = serviceParts.length > 0 ? serviceParts.join(' + ') : 'Servicio';

  const durationMinutes = meta.services.reduce(
    (acc, item) => acc + Math.max(0, item.durationMinutes) * Math.max(1, item.quantity),
    0,
  );

  const serviceAmount = meta.services.reduce(
    (acc, item) => acc + Math.max(0, item.unitPriceEuro) * Math.max(1, item.quantity),
    0,
  );
  const stockAmount = meta.stock.reduce(
    (acc, item) => acc + Math.max(0, item.unitPriceEuro) * Math.max(1, item.quantity),
    0,
  );

  const requiresReservationSignal = meta.services.some(
    (item) => item.requiresReservationSignal || requiresReservationSignalByName(item.name),
  );

  return {
    appointmentTypeName,
    durationMinutes,
    requiresReservationSignal,
    totalAmountEuro: Number((serviceAmount + stockAmount).toFixed(2)),
  };
};

const applyReservationStockOutput = async (
  meta: ReservationMetaPayload,
): Promise<{ ok: true } | { ok: false; error: string }> => {
  if (!meta.stock.length) {
    return { ok: true };
  }

  const pendingUpdates: Array<{ current: StockProductItem; next: StockProductItem }> = [];

  for (const stockItem of meta.stock) {
    const product = stockProductsById.get(stockItem.productId);

    if (!product) {
      return {
        ok: false,
        error: `Producto no encontrado en stock: ${stockItem.productName}.`,
      };
    }

    if (!product.isSellable) {
      return {
        ok: false,
        error: `El producto ${product.productName} no está marcado para venta.`,
      };
    }

    const requestedUnits = Math.max(1, Math.floor(Number(stockItem.quantity) || 1));

    if (product.quantity < requestedUnits) {
      return {
        ok: false,
        error: `Stock insuficiente para ${product.productName}. Quedan ${product.quantity}.`,
      };
    }

    pendingUpdates.push({
      current: product,
      next: normalizeStockProduct({
        ...product,
        quantity: product.quantity - requestedUnits,
      }),
    });
  }

  for (const update of pendingUpdates) {
    try {
      await saveStockProductToDb(update.next);
      stockProductsById.set(update.next.id, update.next);
    } catch (error) {
      console.error('Error descontando stock asociado a reserva:', error);
      return {
        ok: false,
        error: 'No se pudo actualizar el stock de productos asociados a la reserva.',
      };
    }
  }

  void persistStockProductsToDisk();
  return { ok: true };
};

const sanitizeReservationMetaFromRequest = (
  rawMeta: unknown,
  fallback: {
    appointmentTypeName: string;
    durationMinutes: number;
    requiresReservationSignal: boolean;
    linkedClientId?: string;
  },
): ReservationMetaPayload => {
  const parsed =
    typeof rawMeta === 'object' && rawMeta
      ? (rawMeta as Partial<ReservationMetaPayload>)
      : undefined;

  if (!parsed || !Array.isArray(parsed.services)) {
    return buildDefaultReservationMeta(fallback);
  }

  const services = parsed.services
    .map((item) => ({
      id: `${item.id ?? ''}`.trim() || `svc-${Math.random().toString(36).slice(2, 8)}`,
      type: (item.type === 'treatment' ? 'treatment' : 'pack') as 'pack' | 'treatment',
      name: `${item.name ?? ''}`.trim(),
      quantity: Math.max(1, Math.floor(Number(item.quantity ?? 1) || 1)),
      durationMinutes: Math.max(0, Math.floor(Number(item.durationMinutes ?? 0) || 0)),
      unitPriceEuro: Math.max(0, Number(item.unitPriceEuro ?? 0) || 0),
      requiresReservationSignal: Boolean(item.requiresReservationSignal),
    }))
    .filter((item) => item.name);

  const stock = Array.isArray(parsed.stock)
    ? parsed.stock
        .map((item) => ({
          id: `${item.id ?? ''}`.trim() || `stk-${Math.random().toString(36).slice(2, 8)}`,
          productId: `${item.productId ?? ''}`.trim(),
          productName: `${item.productName ?? ''}`.trim(),
          quantity: Math.max(1, Math.floor(Number(item.quantity ?? 1) || 1)),
          unitPriceEuro: Math.max(0, Number(item.unitPriceEuro ?? 0) || 0),
        }))
        .filter((item) => item.productId && item.productName)
    : [];

  if (services.length === 0) {
    return buildDefaultReservationMeta(fallback);
  }

  return {
    version: 1,
    linkedClientId: `${parsed.linkedClientId ?? fallback.linkedClientId ?? ''}`.trim() || undefined,
    discount: normalizeDiscountMetadata(parsed.discount),
    services,
    stock,
    paymentSummary:
      parsed.paymentSummary && typeof parsed.paymentSummary === 'object'
        ? {
            ...parsed.paymentSummary,
            discount: normalizeDiscountMetadata(parsed.paymentSummary.discount),
          }
        : undefined,
  };
};

const createDefaultTrackingInfo = (): EmployeeTrackingInfo => ({
  workStatus: 'idle',
  lastCheckInIso: '',
  lastCheckOutIso: '',
  vacationNote: '',
  sickLeaveNote: '',
  recoveryHoursNote: '',
  history: [],
});

const normalizeTrackingInfo = (
  tracking: EmployeeTrackingInfo | undefined,
): EmployeeTrackingInfo => ({
  ...createDefaultTrackingInfo(),
  ...tracking,
  history: tracking?.history ?? [],
});

const normalizeEmployeePermissions = (permissions: unknown): EmployeePermission[] => {
  if (!Array.isArray(permissions)) {
    return [];
  }

  return permissions.filter((permission): permission is EmployeePermission =>
    ALL_EMPLOYEE_PERMISSIONS.includes(permission as EmployeePermission),
  );
};

const ensureRuntimeDataDir = async (): Promise<void> => {
  await mkdir(runtimeDataDir, { recursive: true });
};

const persistUsersToDisk = async (): Promise<void> => {
  try {
    await ensureRuntimeDataDir();
    const users = Array.from(usersByEmail.values());
    await writeFile(usersBackupFilePath, JSON.stringify(users, null, 2), 'utf8');
  } catch (error) {
    console.error('Error guardando backup local de usuarios:', error);
  }
};

const persistClientCardsToDisk = async (): Promise<void> => {
  try {
    await ensureRuntimeDataDir();
    const cards = Array.from(clientCardsById.values()).map((card) => normalizeClientCard(card));
    await writeFile(clientCardsBackupFilePath, JSON.stringify(cards, null, 2), 'utf8');
  } catch (error) {
    console.error('Error guardando backup local de fichas:', error);
  }
};

const persistStockProductsToDisk = async (): Promise<void> => {
  try {
    await ensureRuntimeDataDir();
    const products = Array.from(stockProductsById.values())
      .map((product) => normalizeStockProduct(product))
      .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));
    await writeFile(stockProductsBackupFilePath, JSON.stringify(products, null, 2), 'utf8');
  } catch (error) {
    console.error('Error guardando backup local de almacén:', error);
  }
};

const persistStockMovementsToDisk = async (): Promise<void> => {
  try {
    await ensureRuntimeDataDir();
    const movements = Array.from(stockMovementsById.values()).sort((a, b) =>
      b.createdAtIso.localeCompare(a.createdAtIso),
    );
    await writeFile(stockMovementsBackupFilePath, JSON.stringify(movements, null, 2), 'utf8');
  } catch (error) {
    console.error('Error guardando historial local de movimientos de stock:', error);
  }
};

const persistStockSalesToDisk = async (): Promise<void> => {
  try {
    await ensureRuntimeDataDir();
    const sales = Array.from(stockSalesById.values())
      .map((sale) => normalizeStockSale(sale))
      .sort((a, b) => b.soldAtIso.localeCompare(a.soldAtIso));
    await writeFile(stockSalesBackupFilePath, JSON.stringify(sales, null, 2), 'utf8');
  } catch (error) {
    console.error('Error guardando backup local de ventas de stock:', error);
  }
};

const loadUsersFromDisk = async (): Promise<AppUser[]> => {
  try {
    const raw = await readFile(usersBackupFilePath, 'utf8');
    const parsed = JSON.parse(raw) as AppUser[];
    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed.map((user) => ({
      ...user,
      email: `${user.email ?? ''}`.toLowerCase(),
      usernameLower: `${user.usernameLower ?? user.username ?? ''}`.toLowerCase(),
      tracking: normalizeTrackingInfo(user.tracking),
      permissions: normalizeEmployeePermissions(user.permissions),
    }));
  } catch {
    return [];
  }
};

const loadClientCardsFromDisk = async (): Promise<ClientCardItem[]> => {
  try {
    const raw = await readFile(clientCardsBackupFilePath, 'utf8');
    const parsed = JSON.parse(raw) as ClientCardItem[];
    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .filter((card) => Boolean(card?.id))
      .map((card) =>
        normalizeClientCard({
          ...card,
          email: `${card.email ?? ''}`.toLowerCase(),
          notes: `${card.notes ?? ''}`,
          treatments: Array.isArray(card.treatments) ? card.treatments : [],
        }),
      );
  } catch {
    return [];
  }
};

const loadStockProductsFromDisk = async (): Promise<StockProductItem[]> => {
  try {
    const raw = await readFile(stockProductsBackupFilePath, 'utf8');
    const parsed = JSON.parse(raw) as StockProductItem[];

    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .filter((product) => Boolean(product?.id))
      .map((product) =>
        normalizeStockProduct({
          ...product,
          createdByEmail: `${product.createdByEmail ?? ''}`.toLowerCase(),
        }),
      );
  } catch {
    return [];
  }
};

const loadStockSalesFromDisk = async (): Promise<StockSaleHistoryItem[]> => {
  try {
    const raw = await readFile(stockSalesBackupFilePath, 'utf8');
    const parsed = JSON.parse(raw) as StockSaleHistoryItem[];

    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed.filter((sale) => Boolean(sale?.id)).map((sale) => normalizeStockSale(sale));
  } catch {
    return [];
  }
};

const loadStockMovementsFromDisk = async (): Promise<StockMovementItem[]> => {
  try {
    const raw = await readFile(stockMovementsBackupFilePath, 'utf8');
    const parsed = JSON.parse(raw) as StockMovementItem[];
    return Array.isArray(parsed)
      ? parsed.filter((movement) => Boolean(movement?.id && movement?.productId))
      : [];
  } catch {
    return [];
  }
};

// ── Cierre de caja helpers ────────────────────────────────────────────────────

const buildCierreId = (): string =>
  `cierre_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

const buildPaymentOperationId = (): string =>
  `payop_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

const normalizePaymentOperationLineItems = (
  value: unknown,
): NonNullable<PaymentOperationDetail['lineItems']> => {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((item) => {
      if (!item || typeof item !== 'object') {
        return null;
      }

      const candidate = item as Partial<NonNullable<PaymentOperationDetail['lineItems']>[number]>;
      const name = `${candidate.name ?? ''}`.trim().slice(0, 160);
      const amount = Number(candidate.amount);
      if (!name || !Number.isFinite(amount)) {
        return null;
      }

      const quantity = Math.max(1, Math.floor(Number(candidate.quantity) || 1));
      return {
        kind: (candidate.kind === 'stock' || candidate.kind === 'other'
          ? candidate.kind
          : 'service') as 'service' | 'stock' | 'other',
        name,
        quantity,
        unitPriceEuro: Number(Math.max(0, Number(candidate.unitPriceEuro) || 0).toFixed(2)),
        amount: Number(amount.toFixed(2)),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
};

const formatPaymentOperationLineItem = (
  item: NonNullable<PaymentOperationDetail['lineItems']>[number],
): string => {
  const formatEuro = (amount: number): string =>
    new Intl.NumberFormat('es-ES', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);

  if (item.quantity > 1) {
    return `${item.name} ×${item.quantity}: ${formatEuro(item.unitPriceEuro)} €/ud = ${formatEuro(item.amount)} €`;
  }

  return `${item.name}: ${formatEuro(item.amount)} €`;
};

const normalizeDiscountMetadata = (value: unknown): DiscountMetadata | null => {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const candidate = value as Partial<DiscountMetadata>;
  const type = candidate.type === 'percentage' || candidate.type === 'fixed' ? candidate.type : null;
  const amount = Number(candidate.amount);
  const original = Number(candidate.originalAmountEuro);
  const final = Number(candidate.finalAmountEuro);
  if (!type || !Number.isFinite(amount) || amount < 0 || !Number.isFinite(original) || original < 0 ||
      !Number.isFinite(final) || final < 0) {
    return null;
  }
  return {
    type,
    amount: Number(amount.toFixed(2)),
    originalAmountEuro: Number(original.toFixed(2)),
    finalAmountEuro: Number(final.toFixed(2)),
    reason: `${candidate.reason ?? ''}`.trim().slice(0, 200) || undefined,
    code: `${candidate.code ?? ''}`.trim().toUpperCase().slice(0, 40) || undefined,
  };
};

const normalizePaymentOperationDetail = (
  detail: PaymentOperationDetail,
): PaymentOperationDetail => {
  const paymentMethod =
    detail.paymentMethod === 'tarjeta' || detail.paymentMethod === 'bizum'
      ? detail.paymentMethod
      : 'efectivo';

  const operationType = normalizePaymentOperationType(detail.operationType);
  const paymentBreakdown = Array.isArray(detail.paymentBreakdown)
    ? detail.paymentBreakdown
        .map((entry) => ({
          method: (entry.method === 'tarjeta' || entry.method === 'bizum'
            ? entry.method
            : 'efectivo') as 'efectivo' | 'tarjeta' | 'bizum',
          amount: Number.isFinite(entry.amount) ? Number(Math.max(0, entry.amount).toFixed(2)) : 0,
        }))
        .filter((entry) => entry.amount > 0)
    : undefined;
  const paymentType =
    detail.paymentType === 'signal' ||
    detail.paymentType === 'final' ||
    detail.paymentType === 'stock' ||
    detail.paymentType === 'client_treatment'
      ? detail.paymentType
      : undefined;
  const voucherPayments = Array.isArray(detail.voucherPayments)
    ? detail.voucherPayments
        .map((entry) => ({
          voucherId: `${entry.voucherId ?? ''}`.trim(),
          amountEuro: Number(Math.max(0, Number(entry.amountEuro) || 0).toFixed(2)),
          clientName: `${entry.clientName ?? ''}`.trim().slice(0, 120) || undefined,
        }))
        .filter((entry) => entry.voucherId && entry.amountEuro > 0)
    : undefined;
  const lineItems = normalizePaymentOperationLineItems(detail.lineItems);
  const concept = `${detail.concept ?? ''}`.trim().slice(0, 800) || 'Operación';
  const conceptWithPrices =
    lineItems.length > 0 && !concept.includes(' · Precios: ')
      ? `${concept} · Precios: ${lineItems.map(formatPaymentOperationLineItem).join(' · ')}`
      : concept;

  return {
    id: `${detail.id ?? buildPaymentOperationId()}`,
    operationType,
    concept: conceptWithPrices.slice(0, 800),
    amount: Number(detail.amount) || 0,
    paymentMethod,
    paymentBreakdown,
    paymentType,
    voucherAmountEuro: Number(Math.max(0, Number(detail.voucherAmountEuro) || 0).toFixed(2)),
    totalCoveredAmountEuro: Number(
      Math.max(0, Number(detail.totalCoveredAmountEuro ?? detail.amount) || 0).toFixed(2),
    ),
    voucherPayments,
    clientCardId: `${detail.clientCardId ?? ''}`.trim() || undefined,
    clientName: `${detail.clientName ?? ''}`.trim().slice(0, 120) || undefined,
    reservationId: `${detail.reservationId ?? ''}`.trim() || undefined,
    reservationDateIso: `${detail.reservationDateIso ?? ''}`.trim() || undefined,
    reservationStartTime: `${detail.reservationStartTime ?? ''}`.trim() || undefined,
    appointmentTypeName: `${detail.appointmentTypeName ?? ''}`.trim().slice(0, 160) || undefined,
    lineItems,
    performedByEmail: `${detail.performedByEmail ?? ''}`.trim().toLowerCase(),
    createdAtIso: `${detail.createdAtIso ?? new Date().toISOString()}`,
    discount: normalizeDiscountMetadata(detail.discount),
  };
};

const normalizePaymentOperationDetails = (value: unknown): PaymentOperationDetail[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((item) => {
      if (!item || typeof item !== 'object') {
        return null;
      }

      const candidate = item as Partial<PaymentOperationDetail>;
      return normalizePaymentOperationDetail({
        id: `${candidate.id ?? ''}`,
        operationType: normalizePaymentOperationType(candidate.operationType),
        concept: `${candidate.concept ?? ''}`,
        amount: Number(candidate.amount) || 0,
        paymentMethod:
          candidate.paymentMethod === 'tarjeta' || candidate.paymentMethod === 'bizum'
            ? candidate.paymentMethod
            : 'efectivo',
        paymentBreakdown: candidate.paymentBreakdown,
        paymentType: candidate.paymentType,
        voucherAmountEuro: candidate.voucherAmountEuro,
        totalCoveredAmountEuro: candidate.totalCoveredAmountEuro,
        voucherPayments: candidate.voucherPayments,
        clientCardId: candidate.clientCardId,
        clientName: candidate.clientName,
        reservationId: candidate.reservationId,
        reservationDateIso: candidate.reservationDateIso,
        reservationStartTime: candidate.reservationStartTime,
        appointmentTypeName: candidate.appointmentTypeName,
        lineItems: candidate.lineItems,
        performedByEmail: `${candidate.performedByEmail ?? ''}`,
        createdAtIso: `${candidate.createdAtIso ?? new Date().toISOString()}`,
        discount: candidate.discount,
      });
    })
    .filter(
      (detail): detail is PaymentOperationDetail =>
        detail !== null && (detail.amount > 0 || Number(detail.voucherAmountEuro ?? 0) > 0),
    )
    .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));
};

const normalizeCierre = (cierre: CierreCajaItem): CierreCajaItem => ({
  id: `${cierre.id ?? ''}`,
  fechaIso: `${cierre.fechaIso ?? ''}`,
  efectivo: Number(cierre.efectivo) || 0,
  tarjeta: Number(cierre.tarjeta) || 0,
  bizum: Number(cierre.bizum) || 0,
  total: Number(cierre.total) || 0,
  notas: `${cierre.notas ?? ''}`,
  registradoPorEmail: `${cierre.registradoPorEmail ?? ''}`,
  createdAtIso: `${cierre.createdAtIso ?? new Date().toISOString()}`,
  enviadoAlServicioFiscal: Boolean(cierre.enviadoAlServicioFiscal),
  idServicioFiscal: `${cierre.idServicioFiscal ?? ''}`,
  operationDetails: normalizePaymentOperationDetails(cierre.operationDetails),
});

const getLatestCierreForDate = (dateIso: string): CierreCajaItem | null => {
  const normalizedDateIso = `${dateIso ?? ''}`.trim();

  if (!normalizedDateIso) {
    return null;
  }

  const cierresForDate = Array.from(cierreCajaById.values())
    .map(hydrateCierreWithDailyPaymentDetails)
    .filter((cierre) => cierre.fechaIso === normalizedDateIso)
    .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));

  return cierresForDate[0] ?? null;
};

const parseCierreAmount = (value: unknown): number | null => {
  if (value === undefined || value === null || value === '') {
    return 0;
  }

  const amount = Number(value);

  if (!Number.isFinite(amount)) {
    return null;
  }

  return amount;
};

const persistCierreCajaToDisk = async (): Promise<void> => {
  try {
    const data = Array.from(cierreCajaById.values());
    await writeFile(cierreCajaBackupFilePath, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error('[cierre-caja] Error persisting to disk:', err);
  }
};

const loadCierreCajaFromDisk = async (): Promise<CierreCajaItem[]> => {
  try {
    const raw = await readFile(cierreCajaBackupFilePath, 'utf8');
    const parsed = JSON.parse(raw) as CierreCajaItem[];

    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed.filter((c) => Boolean(c?.id)).map(normalizeCierre);
  } catch {
    return [];
  }
};

const normalizeDailyPaymentSummary = (item: DailyPaymentSummaryItem): DailyPaymentSummaryItem => {
  const efectivo = Number(item.efectivo) || 0;
  const tarjeta = Number(item.tarjeta) || 0;
  const bizum = Number(item.bizum) || 0;
  return {
    dateIso: `${item.dateIso ?? ''}`,
    efectivo,
    tarjeta,
    bizum,
    total: Number((efectivo + tarjeta + bizum).toFixed(2)),
    updatedAtIso: `${item.updatedAtIso ?? new Date().toISOString()}`,
    operationDetails: normalizePaymentOperationDetails(item.operationDetails),
  };
};

const hydrateCierreWithDailyPaymentDetails = (cierre: CierreCajaItem): CierreCajaItem => {
  const normalized = normalizeCierre(cierre);
  const dailySummary = dailyPaymentsByDateIso.get(normalized.fechaIso);

  if (!dailySummary?.operationDetails.length) {
    return normalized;
  }

  const dailyOperationsById = new Map(
    dailySummary.operationDetails.map((detail) => [detail.id, detail]),
  );
  const operationDetails = normalized.operationDetails.map((detail) => {
    const dailyDetail = dailyOperationsById.get(detail.id);
    if (!dailyDetail) {
      return detail;
    }

    const concept = detail.concept.includes(' · Precios: ')
      ? detail.concept
      : dailyDetail.concept.includes(' · Precios: ')
        ? dailyDetail.concept
        : detail.concept;

    return normalizePaymentOperationDetail({
      ...dailyDetail,
      ...detail,
      concept,
      paymentBreakdown: detail.paymentBreakdown?.length
        ? detail.paymentBreakdown
        : dailyDetail.paymentBreakdown,
      paymentType: detail.paymentType ?? dailyDetail.paymentType,
      clientCardId: detail.clientCardId ?? dailyDetail.clientCardId,
      clientName: detail.clientName ?? dailyDetail.clientName,
      reservationId: detail.reservationId ?? dailyDetail.reservationId,
      reservationDateIso: detail.reservationDateIso ?? dailyDetail.reservationDateIso,
      reservationStartTime: detail.reservationStartTime ?? dailyDetail.reservationStartTime,
      appointmentTypeName: detail.appointmentTypeName ?? dailyDetail.appointmentTypeName,
      lineItems: detail.lineItems?.length ? detail.lineItems : dailyDetail.lineItems,
    });
  });

  return { ...normalized, operationDetails };
};

const hydrateCierreWithReservationDetails = (
  cierre: CierreCajaItem,
  reservations: Awaited<ReturnType<typeof listReservationsForAdmin>>,
): CierreCajaItem => {
  const normalized = hydrateCierreWithDailyPaymentDetails(cierre);
  const operationDetails = normalized.operationDetails.map((detail) => {
    if (detail.lineItems?.length) {
      return detail;
    }

    if (detail.operationType === 'stock_sale') {
      const stockConcept = detail.concept.match(/^Venta stock:\s*(.+?)\s+\((\d+)\s+ud\.\)/i);
      if (!stockConcept) {
        return detail;
      }

      const productName = stockConcept[1].trim();
      const quantity = Math.max(1, Number(stockConcept[2]) || 1);
      const matchingSale = Array.from(stockSalesById.values())
        .filter(
          (sale) =>
            sale.productName.trim().toLowerCase() === productName.toLowerCase() &&
            sale.soldUnits === quantity &&
            Math.abs(sale.totalAmount - detail.amount) < 0.01,
        )
        .sort(
          (a, b) =>
            Math.abs(new Date(a.soldAtIso).getTime() - new Date(detail.createdAtIso).getTime()) -
            Math.abs(new Date(b.soldAtIso).getTime() - new Date(detail.createdAtIso).getTime()),
        )[0];
      const unitPriceEuro = matchingSale?.unitPrice ?? Number((detail.amount / quantity).toFixed(2));
      const clientName = detail.concept.match(/\)\s+·\s+(.+)$/)?.[1]?.trim();

      return normalizePaymentOperationDetail({
        ...detail,
        clientCardId: detail.clientCardId ?? matchingSale?.clientCardId,
        clientName: detail.clientName ?? clientName,
        lineItems: [
          {
            kind: 'stock',
            name: productName,
            quantity,
            unitPriceEuro,
            amount: detail.amount,
          },
        ],
      });
    }

    if (detail.operationType === 'client_pack_payment') {
      const treatmentName = detail.concept.replace(/^Pack:\s*/i, '').trim();
      if (!treatmentName) {
        return detail;
      }

      const matchingTreatment = Array.from(clientCardsById.values())
        .flatMap((card) =>
          (card.treatments ?? [])
            .filter(
              (treatment) =>
                treatment.name.trim().toLowerCase() === treatmentName.toLowerCase() &&
                Number(treatment.priceEuro ?? 0) === detail.amount,
            )
            .map((treatment) => ({ card, treatment })),
        )
        .sort(
          (a, b) =>
            Math.abs(new Date(a.treatment.createdAtIso).getTime() - new Date(detail.createdAtIso).getTime()) -
            Math.abs(new Date(b.treatment.createdAtIso).getTime() - new Date(detail.createdAtIso).getTime()),
        )[0];

      return normalizePaymentOperationDetail({
        ...detail,
        clientCardId: detail.clientCardId ?? matchingTreatment?.card.id,
        clientName: detail.clientName ?? matchingTreatment?.card.fullName,
        lineItems: [
          {
            kind: 'service',
            name: treatmentName,
            quantity: 1,
            unitPriceEuro: detail.amount,
            amount: detail.amount,
          },
        ],
      });
    }

    const scheduleMatch = detail.concept.match(/(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/);
    const prefix = scheduleMatch
      ? detail.concept.slice(0, scheduleMatch.index).replace(/^Pago final cita:\s*/i, '')
      : '';
    const [parsedClientName = '', ...parsedAppointmentNameParts] = prefix
      .split(' · ')
      .map((part) => part.trim());
    const clientName = detail.clientName || parsedClientName;
    const appointmentTypeName =
      detail.appointmentTypeName || parsedAppointmentNameParts.join(' · ');
    const reservation = reservations.find((item) => {
      if (detail.reservationId) {
        return item.id === detail.reservationId;
      }

      if (!scheduleMatch || item.dateIso !== scheduleMatch[1]) {
        return false;
      }

      const itemTime = `${item.startTime ?? ''}`.slice(0, 5);
      if (itemTime !== scheduleMatch[2]) {
        return false;
      }

      return (
        !clientName ||
        `${item.customerName ?? ''}`.trim().toLowerCase() === clientName.trim().toLowerCase()
      );
    });

    if (!reservation) {
      return detail;
    }

    const meta = parseReservationMetaFromComments(reservation.additionalComments).meta;
    const reservationServices = meta?.services ?? [];
    const reservationStock = meta?.stock ?? [];
    const allLineItems: NonNullable<PaymentOperationDetail['lineItems']> = meta
      ? [
          ...reservationServices.map((item) => ({
            kind: 'service' as const,
            name: item.name,
            quantity: item.quantity,
            unitPriceEuro: item.unitPriceEuro,
            amount: Number((item.unitPriceEuro * item.quantity).toFixed(2)),
          })),
          ...reservationStock.map((item) => ({
            kind: 'stock' as const,
            name: item.productName,
            quantity: item.quantity,
            unitPriceEuro: item.unitPriceEuro,
            amount: Number((item.unitPriceEuro * item.quantity).toFixed(2)),
          })),
        ]
      : (appointmentTypeName || reservation.appointmentTypeName)
          .split(' + ')
          .map((name) => name.trim())
          .filter(Boolean)
          .map((name) => {
            const unitPriceEuro = getServicePriceByName(name, false);
            return {
              kind: 'service' as const,
              name,
              quantity: 1,
              unitPriceEuro,
              amount: unitPriceEuro,
            };
          });

    const conceptsMatch = detail.concept.match(/Conceptos:\s*(.+?)(?:\s+·\s+(?:efectivo|tarjeta|bizum))?$/i);
    const paidLabels = conceptsMatch?.[1]
      ? new Set(conceptsMatch[1].split(',').map((label) => label.trim()).filter(Boolean))
      : null;
    const lineItems = paidLabels
      ? allLineItems.filter((item) => {
          const label =
            item.kind === 'stock' ? `${item.name} x${item.quantity}` : item.name;
          return paidLabels.has(label);
        })
      : allLineItems;

    if (lineItems.length === 0) {
      return detail;
    }

    const lineItemsTotal = lineItems.reduce((sum, item) => sum + item.amount, 0);
    const adjustment = Number((detail.amount - lineItemsTotal).toFixed(2));
    if (Math.abs(adjustment) > 0.01) {
      lineItems.push({
        kind: 'other',
        name: adjustment > 0 ? 'Ajuste de cobro' : 'Descuento aplicado',
        quantity: 1,
        unitPriceEuro: Math.abs(adjustment),
        amount: adjustment,
      });
    }

    return normalizePaymentOperationDetail({
      ...detail,
      clientCardId: detail.clientCardId ?? meta?.linkedClientId,
      clientName: detail.clientName || reservation.customerName,
      reservationId: detail.reservationId || reservation.id,
      reservationDateIso: detail.reservationDateIso || reservation.dateIso,
      reservationStartTime: detail.reservationStartTime || reservation.startTime,
      appointmentTypeName: detail.appointmentTypeName || reservation.appointmentTypeName,
      lineItems,
    });
  });

  return { ...normalized, operationDetails };
};

const persistDailyPaymentsToDisk = async (): Promise<void> => {
  try {
    const data = Array.from(dailyPaymentsByDateIso.values());
    await writeFile(dailyPaymentsBackupFilePath, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error('[daily-payments] Error persisting to disk:', err);
  }
};

const loadDailyPaymentsFromDisk = async (): Promise<DailyPaymentSummaryItem[]> => {
  try {
    const raw = await readFile(dailyPaymentsBackupFilePath, 'utf8');
    const parsed = JSON.parse(raw) as DailyPaymentSummaryItem[];

    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .filter((item) => Boolean(item?.dateIso))
      .map((item) => normalizeDailyPaymentSummary(item));
  } catch {
    return [];
  }
};

const addPaymentToDailySummary = (
  dateIso: string,
  paymentMethod: 'efectivo' | 'tarjeta' | 'bizum',
  amount: number,
  operationDetail: {
    operationType: PaymentOperationType;
    concept: string;
    performedByEmail: string;
    paymentBreakdown?: Array<{ method: 'efectivo' | 'tarjeta' | 'bizum'; amount: number }>;
    paymentType?: 'signal' | 'final' | 'stock' | 'client_treatment';
    voucherAmountEuro?: number;
    totalCoveredAmountEuro?: number;
    voucherPayments?: Array<{ voucherId: string; amountEuro: number; clientName?: string }>;
    clientCardId?: string;
    clientName?: string;
    reservationId?: string;
    reservationDateIso?: string;
    reservationStartTime?: string;
    appointmentTypeName?: string;
    lineItems?: PaymentOperationDetail['lineItems'];
  },
): DailyPaymentSummaryItem => {
  const current = dailyPaymentsByDateIso.get(dateIso) ?? {
    dateIso,
    efectivo: 0,
    tarjeta: 0,
    bizum: 0,
    total: 0,
    updatedAtIso: new Date().toISOString(),
    operationDetails: [],
  };

  const detail = normalizePaymentOperationDetail({
    ...operationDetail,
    id: buildPaymentOperationId(),
    operationType: operationDetail.operationType,
    concept: operationDetail.concept,
    amount,
    paymentMethod,
    performedByEmail: operationDetail.performedByEmail,
    createdAtIso: new Date().toISOString(),
  });

  const paymentAllocations = operationDetail.paymentBreakdown?.length
    ? operationDetail.paymentBreakdown
    : [{ method: paymentMethod, amount }];
  const next: DailyPaymentSummaryItem = {
    ...current,
    updatedAtIso: new Date().toISOString(),
    operationDetails: [detail, ...(current.operationDetails ?? [])],
  };

  // Los gastos se guardan con importe positivo pero restan del método con el que se pagaron.
  const sign = operationDetail.operationType === 'expense' ? -1 : 1;
  paymentAllocations.forEach((allocation) => {
    next[allocation.method] = Number(
      (next[allocation.method] + sign * allocation.amount).toFixed(2),
    );
  });

  const normalized = normalizeDailyPaymentSummary(next);
  dailyPaymentsByDateIso.set(dateIso, normalized);
  void persistDailyPaymentsToDisk();
  saveDailyPaymentToDb(normalized).catch((err: unknown) => {
    console.error('Error persistiendo cobro diario en DB:', err);
  });
  return normalized;
};

const appendTrackingHistory = (
  tracking: EmployeeTrackingInfo,
  action: EmployeeTrackingAction,
  createdAtIso: string,
  note: string,
): EmployeeTrackingInfo => ({
  ...tracking,
  history: [
    {
      action,
      createdAtIso,
      note,
    },
    ...tracking.history,
  ].slice(0, maxEmployeeTrackingHistoryItems),
});

const resolveNextTrackingState = (
  currentTracking: EmployeeTrackingInfo,
  action: EmployeeTrackingAction,
  note: string,
  nowIso: string,
): EmployeeTrackingInfo | null => {
  switch (action) {
    case 'check_in':
      return appendTrackingHistory(
        {
          ...currentTracking,
          workStatus: 'working',
          lastCheckInIso: nowIso,
          vacationNote: '',
          sickLeaveNote: '',
          recoveryHoursNote: '',
        },
        'check_in',
        nowIso,
        note || 'Entrada registrada',
      );
    case 'check_out':
      return appendTrackingHistory(
        {
          ...currentTracking,
          workStatus: 'idle',
          lastCheckOutIso: nowIso,
        },
        'check_out',
        nowIso,
        note || 'Salida registrada',
      );
    case 'vacation':
      return appendTrackingHistory(
        {
          ...currentTracking,
          workStatus: 'vacation',
          vacationNote: note || 'Vacaciones registradas',
        },
        'vacation',
        nowIso,
        note || 'Vacaciones registradas',
      );
    case 'sick_leave':
      return appendTrackingHistory(
        {
          ...currentTracking,
          workStatus: 'sick_leave',
          sickLeaveNote: note || 'Baja registrada',
        },
        'sick_leave',
        nowIso,
        note || 'Baja registrada',
      );
    case 'recovering_hours':
      return appendTrackingHistory(
        {
          ...currentTracking,
          workStatus: 'recovering_hours',
          recoveryHoursNote: note || 'Recuperación de horas',
        },
        'recovering_hours',
        nowIso,
        note || 'Recuperación de horas',
      );
    case 'clear_status':
      return appendTrackingHistory(
        {
          ...currentTracking,
          workStatus: 'idle',
          vacationNote: '',
          sickLeaveNote: '',
          recoveryHoursNote: '',
        },
        'clear_status',
        nowIso,
        note || 'Estado limpiado',
      );
    default:
      return null;
  }
};

const getRoleForEmail = (email: string): AppUserRole => {
  if (email === adminOwnerEmail) {
    return 'superadmin';
  }

  if (adminEmployeeEmails.has(email)) {
    return 'admin';
  }

  return 'client';
};

const upsertUser = (user: AppUser): void => {
  usersByEmail.set(user.email, user);
  usersByUsername.set(user.usernameLower, user);
  void persistUsersToDisk();
  saveUserToDb(user).catch((err: unknown) => {
    console.error('Error persistiendo usuario en DB:', err);
  });
};

const getSuperadminUser = (): AppUser | null => {
  for (const user of usersByEmail.values()) {
    if (user.role === 'superadmin') {
      return user;
    }
  }

  return null;
};

const syncAdminOwnerEmailFromUsers = (): void => {
  const superadmin = getSuperadminUser();

  if (superadmin) {
    adminOwnerEmail = superadmin.email;
  }
};

const seedAuthUsers = (): void => {
  if (authSeeded) {
    return;
  }

  authSeeded = true;

  const existingSuperadmin = getSuperadminUser();

  if (existingSuperadmin) {
    adminOwnerEmail = existingSuperadmin.email;
    return;
  }

  const ownerPassword = process.env['ADMIN_SUPERADMIN_PASSWORD'] ?? 'Hair-studio';
  const ownerUsername = process.env['ADMIN_SUPERADMIN_USERNAME']?.trim() || 'admin';
  const ownerUsernameLower = ownerUsername.toLowerCase();
  const existingOwnerByEmail = usersByEmail.get(adminOwnerEmail);
  const existingOwnerByUsername = usersByUsername.get(ownerUsernameLower);

  if (existingOwnerByEmail) {
    usersByUsername.delete(existingOwnerByEmail.usernameLower);
  }

  if (existingOwnerByUsername && existingOwnerByUsername.email !== adminOwnerEmail) {
    usersByEmail.delete(existingOwnerByUsername.email);
  }

  upsertUser({
    id: existingOwnerByEmail?.id ?? buildUserId(),
    email: adminOwnerEmail,
    username: ownerUsername,
    usernameLower: ownerUsernameLower,
    passwordHash: hashPassword(ownerPassword),
    role: 'superadmin',
    createdAtIso: existingOwnerByEmail?.createdAtIso ?? new Date().toISOString(),
    tracking: normalizeTrackingInfo(existingOwnerByEmail?.tracking),
  });

  if (process.env['SEED_MOCK_CLIENTS'] !== 'true') {
    void persistClientCardsToDisk();
    return;
  }

  const mockClients: Array<{ fullName: string; email: string; phone: string; notes: string }> = [
    {
      fullName: 'Lucía Martín',
      email: 'lucia.martin@cliente.local',
      phone: '611 100 101',
      notes: 'Le gusta reservar por la tarde.',
    },
    {
      fullName: 'Carmen Ruiz',
      email: 'carmen.ruiz@cliente.local',
      phone: '611 100 102',
      notes: 'Piel sensible en cuero cabelludo.',
    },
    {
      fullName: 'Marta Alonso',
      email: 'marta.alonso@cliente.local',
      phone: '611 100 103',
      notes: 'Prefiere tonos fríos.',
    },
    {
      fullName: 'Patricia Gómez',
      email: 'patricia.gomez@cliente.local',
      phone: '611 100 104',
      notes: 'Suele pedir corte + peinado.',
    },
    {
      fullName: 'Laura Pérez',
      email: 'laura.perez@cliente.local',
      phone: '611 100 105',
      notes: 'Avisar con antelación para sábados.',
    },
    {
      fullName: 'Ana Torres',
      email: 'ana.torres@cliente.local',
      phone: '611 100 106',
      notes: 'Cabello muy largo.',
    },
    {
      fullName: 'Elena Navarro',
      email: 'elena.navarro@cliente.local',
      phone: '611 100 107',
      notes: 'Cliente recurrente mensual.',
    },
    {
      fullName: 'Sonia Díaz',
      email: 'sonia.diaz@cliente.local',
      phone: '611 100 108',
      notes: 'Prefiere cita temprana.',
    },
    {
      fullName: 'Natalia Castro',
      email: 'natalia.castro@cliente.local',
      phone: '611 100 109',
      notes: 'Mechas cada 8 semanas.',
    },
    {
      fullName: 'Beatriz Molina',
      email: 'beatriz.molina@cliente.local',
      phone: '611 100 110',
      notes: 'Suele venir con pack cuidado.',
    },
  ];

  const mockClientTreatmentPlans: Array<Array<{ name: string; note: string }>> = [
    [
      { name: 'Corte + peinado', note: 'Retoque mensual' },
      { name: 'Hidratación profunda', note: 'Cabello seco' },
      { name: 'Corte + peinado', note: 'Mantenimiento de puntas' },
    ],
    [
      { name: 'Color raíz', note: 'Cobertura de cana' },
      { name: 'Matiz', note: 'Neutralizar tonos cálidos' },
      { name: 'Color raíz', note: 'Mantenimiento del color' },
      { name: 'Tratamiento calmante', note: 'Cuero cabelludo sensible' },
    ],
    [
      { name: 'Balayage', note: 'Reflejos suaves' },
      { name: 'Matiz', note: 'Tonos fríos' },
      { name: 'Balayage', note: 'Refuerzo de medios y puntas' },
      { name: 'Corte + peinado', note: 'Dar forma final' },
    ],
    [
      { name: 'Corte + peinado', note: 'Cambio de look' },
      { name: 'Botox capilar', note: 'Control de encrespado' },
      { name: 'Peinado evento', note: 'Boda de tarde' },
    ],
    [
      { name: 'Mechas babylight', note: 'Iluminar contorno' },
      { name: 'Matiz', note: 'Ajuste ceniza' },
      { name: 'Mechas babylight', note: 'Mantenimiento parcial' },
      { name: 'Hidratación profunda', note: 'Recuperación post-color' },
      { name: 'Corte + peinado', note: 'Saneado' },
    ],
    [
      { name: 'Alisado keratina', note: 'Reducir volumen' },
      { name: 'Corte + peinado', note: 'Definir capas largas' },
      { name: 'Hidratación profunda', note: 'Sellado de puntas' },
    ],
    [
      { name: 'Color fantasía', note: 'Tono cereza' },
      { name: 'Matiz', note: 'Brillo extra' },
      { name: 'Color fantasía', note: 'Refresco de intensidad' },
      { name: 'Tratamiento reparación', note: 'Proteger fibra' },
    ],
    [
      { name: 'Corte pixie', note: 'Repaso de nuca' },
      { name: 'Color raíz', note: 'Cobertura parcial' },
      { name: 'Corte pixie', note: 'Texturizado superior' },
      { name: 'Peinado express', note: 'Antes del trabajo' },
    ],
    [
      { name: 'Mechas balayage', note: 'Claridad media melena' },
      { name: 'Matiz', note: 'Enfriar reflejo' },
      { name: 'Mechas balayage', note: 'Mantenimiento cada 8 semanas' },
      { name: 'Hidratación profunda', note: 'Post decoloración' },
    ],
    [
      { name: 'Pack cuidado', note: 'Lavado + mascarilla + masaje' },
      { name: 'Corte + peinado', note: 'Largo medio' },
      { name: 'Pack cuidado', note: 'Sesión de mantenimiento' },
      { name: 'Brushing', note: 'Acabado de volumen' },
      { name: 'Pack cuidado', note: 'Hidratación intensiva' },
    ],
  ];

  mockClients.forEach((mockClient, index) => {
    const normalizedEmail = mockClient.email.toLowerCase();
    const existing = Array.from(clientCardsById.values()).find(
      (card) => card.email === normalizedEmail,
    );

    if (existing) {
      if (!existing.treatments) {
        clientCardsById.set(
          existing.id,
          normalizeClientCard({
            ...existing,
            treatments: [],
          }),
        );
      }

      return;
    }

    const nowDate = new Date();
    nowDate.setDate(nowDate.getDate() - (index + 1) * 3);

    const treatmentPlan = mockClientTreatmentPlans[index % mockClientTreatmentPlans.length];
    const cardId = buildClientCardId();

    clientCardsById.set(
      cardId,
      normalizeClientCard({
        id: cardId,
        fullName: mockClient.fullName,
        email: normalizedEmail,
        phone: mockClient.phone,
        notes: mockClient.notes,
        createdAtIso: nowDate.toISOString(),
        createdByEmail: adminOwnerEmail,
        treatments: treatmentPlan.map((item, treatmentIndex) => {
          const treatmentDate = new Date(nowDate);
          treatmentDate.setDate(nowDate.getDate() - (treatmentPlan.length - treatmentIndex) * 7);

          return {
            id: buildClientTreatmentId(),
            name: item.name,
            note: item.note,
            createdAtIso: treatmentDate.toISOString(),
            createdByEmail: adminOwnerEmail,
          };
        }),
      }),
    );
  });

  const ireneEmail = 'eneridelgado@gmail.com';
  const ireneMockPasswordHash = hashPassword('Qwertyu!');
  const ireneExistingCard = Array.from(clientCardsById.values()).find(
    (card) => card.email === ireneEmail,
  );

  const ireneMockTreatments: Array<{ name: string; note: string; createdAtIso: string }> = [
    {
      name: 'Pack Corte y Peinado',
      note: '[MOCK IRENE] Reserva pasada · septiembre',
      createdAtIso: '2025-09-12T10:30:00.000Z',
    },
    {
      name: 'Pack Color',
      note: '[MOCK IRENE] Reserva pasada · octubre',
      createdAtIso: '2025-10-18T16:00:00.000Z',
    },
    {
      name: 'Pack Ilumina',
      note: '[MOCK IRENE] Reserva pasada · noviembre',
      createdAtIso: '2025-11-23T11:00:00.000Z',
    },
    {
      name: 'Pack Invitada · Opción 2',
      note: '[MOCK IRENE] Reserva pasada · enero',
      createdAtIso: '2026-01-11T09:30:00.000Z',
    },
    {
      name: 'Pack Corte',
      note: '[MOCK IRENE] Reserva pasada · febrero',
      createdAtIso: '2026-02-07T17:30:00.000Z',
    },
  ];

  const ireneCurrentTreatments = ireneExistingCard?.treatments ?? [];
  const ireneHasMockTreatments = ireneCurrentTreatments.some((treatment) =>
    treatment.note.includes('[MOCK IRENE]'),
  );

  const ireneCard: ClientCardItem = normalizeClientCard(
    ireneExistingCard
      ? {
          ...ireneExistingCard,
          fullName: ireneExistingCard.fullName || 'Irene Delgado',
          phone: ireneExistingCard.phone || '611 200 200',
          notes: ireneExistingCard.notes || 'Cliente demo para visualización de historial.',
          passwordHash: ireneMockPasswordHash,
          treatments: ireneHasMockTreatments
            ? ireneCurrentTreatments
            : [
                ...ireneMockTreatments.map((item) => ({
                  id: buildClientTreatmentId(),
                  name: item.name,
                  note: item.note,
                  createdAtIso: item.createdAtIso,
                  createdByEmail: adminOwnerEmail,
                })),
                ...ireneCurrentTreatments,
              ],
        }
      : {
          id: buildClientCardId(),
          fullName: 'Irene Delgado',
          email: ireneEmail,
          phone: '611 200 200',
          notes: 'Cliente demo para visualización de historial.',
          createdAtIso: '2025-09-10T09:00:00.000Z',
          createdByEmail: adminOwnerEmail,
          passwordHash: ireneMockPasswordHash,
          treatments: ireneMockTreatments.map((item) => ({
            id: buildClientTreatmentId(),
            name: item.name,
            note: item.note,
            createdAtIso: item.createdAtIso,
            createdByEmail: adminOwnerEmail,
          })),
        },
  );

  clientCardsById.set(ireneCard.id, ireneCard);
  saveClientCardToDb(ireneCard).catch((err: unknown) => {
    console.error('Error persistiendo mock de Irene en DB:', err);
  });

  void persistClientCardsToDisk();
};

const createAuthSessionToken = (user: AppUser, expiresAtMs: number): string => {
  const payload = toBase64Url(
    JSON.stringify({
      email: user.email,
      role: user.role,
      exp: expiresAtMs,
    }),
  );
  const signature = signAuthTokenValue(payload);

  return `${payload}.${signature}`;
};

const verifyAuthSessionToken = (
  token: string,
): { email: string; role: AppUserRole; exp: number } | null => {
  const [payloadPart, signaturePart] = token.split('.');

  if (!payloadPart || !signaturePart || !authSessionSecret) {
    return null;
  }

  const expectedSignature = signAuthTokenValue(payloadPart);

  if (expectedSignature.length !== signaturePart.length) {
    return null;
  }

  const isValidSignature = timingSafeEqual(
    Buffer.from(expectedSignature),
    Buffer.from(signaturePart),
  );

  if (!isValidSignature) {
    return null;
  }

  try {
    const parsed = JSON.parse(fromBase64Url(payloadPart)) as {
      email?: unknown;
      role?: unknown;
      exp?: unknown;
    };

    if (
      typeof parsed.email !== 'string' ||
      typeof parsed.role !== 'string' ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }

    if (!['superadmin', 'admin', 'client'].includes(parsed.role)) {
      return null;
    }

    if (parsed.exp <= Date.now()) {
      return null;
    }

    return {
      email: parsed.email.toLowerCase(),
      role: parsed.role as AppUserRole,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
};

const getUserByIdentity = (identity: string): AppUser | null => {
  const value = identity.trim().toLowerCase();

  if (!value) {
    return null;
  }

  return usersByEmail.get(value) ?? usersByUsername.get(value) ?? null;
};

const getAuthSession = (cookieHeader: string | undefined): AppSession => {
  seedAuthUsers();

  const authToken = getCookieValue(cookieHeader, authCookieName);

  if (authToken) {
    const verified = verifyAuthSessionToken(authToken);

    if (verified) {
      const user = usersByEmail.get(verified.email);

      if (user) {
        const effectiveRole = getEffectiveUserRole(user);

        return {
          isAuthenticated: true,
          isAdmin: effectiveRole === 'admin' || effectiveRole === 'superadmin',
          email: user.email,
          username: user.username,
          role: effectiveRole,
        };
      }
    }
  }

  // Compatibilidad temporal: mantiene acceso por enlace mágico de email.
  const adminMagicToken = getCookieValue(cookieHeader, adminCookieName);

  if (adminMagicToken) {
    const verified = verifyAdminMagicToken(adminMagicToken);

    if (verified && verified.email === adminOwnerEmail) {
      return {
        isAuthenticated: true,
        isAdmin: true,
        email: adminOwnerEmail,
        username: usersByEmail.get(adminOwnerEmail)?.username ?? 'jefa',
        role: 'superadmin',
      };
    }
  }

  return {
    isAuthenticated: false,
    isAdmin: false,
    email: '',
    username: '',
    role: '',
  };
};

const buildAuthCookieValue = (token: string, maxAgeSeconds: number): string => {
  const secureFlag = process.env['NODE_ENV'] === 'production' ? '; Secure' : '';

  return `${authCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secureFlag}`;
};

const clearAuthCookies = (): string[] => {
  const secureFlag = process.env['NODE_ENV'] === 'production' ? '; Secure' : '';

  return [
    `${authCookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`,
    `${adminCookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`,
  ];
};

const isAdminRequest = (cookieHeader: string | undefined): { isAdmin: boolean; email: string } => {
  const session = getAuthSession(cookieHeader);

  if (!session.isAdmin) {
    return { isAdmin: false, email: '' };
  }

  return { isAdmin: true, email: session.email };
};

const isPersistenceDebugAllowed = (_req: express.Request): boolean => true;

const isSuperadminRequest = (
  cookieHeader: string | undefined,
): { isSuperadmin: boolean; email: string } => {
  const session = getAuthSession(cookieHeader);

  if (session.role !== 'superadmin') {
    return { isSuperadmin: false, email: '' };
  }

  return { isSuperadmin: true, email: session.email };
};

const getEffectiveUserRole = (user: AppUser): AppUserRole => {
  if (user.role === 'client' && (user.permissions?.length ?? 0) > 0) {
    return 'admin';
  }

  return user.role;
};

const listUsersForSuperadmin = (): AdminEmployeeItem[] =>
  Array.from(usersByEmail.values())
    .map((user) => ({
      email: user.email,
      username: user.username,
      role: getEffectiveUserRole(user),
      createdAtIso: user.createdAtIso,
      tracking: normalizeTrackingInfo(user.tracking),
      permissions: user.permissions ?? [],
    }))
    .sort((a, b) => {
      if (a.role === b.role) {
        return a.email.localeCompare(b.email);
      }

      if (a.role === 'superadmin') return -1;
      if (b.role === 'superadmin') return 1;
      if (a.role === 'admin') return -1;
      if (b.role === 'admin') return 1;
      return 0;
    });

const normalizeWorkerEmail = (value: string | null | undefined): string =>
  `${value ?? ''}`.trim().toLowerCase();

const isAssignableWorkerUser = (user: AppUser | undefined): boolean => {
  if (!user) {
    return false;
  }

  const role = getEffectiveUserRole(user);
  return role === 'admin' || role === 'superadmin';
};

const listAssignableWorkerEmails = (): string[] => {
  seedAuthUsers();

  return Array.from(usersByEmail.values())
    .filter((user) => isAssignableWorkerUser(user))
    .map((user) => normalizeWorkerEmail(user.email))
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
};

const listPublicBookingWorkerEmails = (): string[] => {
  seedAuthUsers();

  return Array.from(usersByEmail.values())
    .filter((user) => {
      if (!isAssignableWorkerUser(user)) {
        return false;
      }

      return getEffectiveUserRole(user) === 'superadmin' ||
        Boolean(user.permissions?.includes('reservas_online'));
    })
    .map((user) => normalizeWorkerEmail(user.email))
    .filter(Boolean);
};

const getMaxConcurrentReservationsForSlot = (): number =>
  Math.max(1, listAssignableWorkerEmails().length);

const getMaxConcurrentPublicReservationsForSlot = (): number =>
  listPublicBookingWorkerEmails().length;

const listPublicBookingExcludedWorkerEmails = (): string[] => {
  const publicWorkers = new Set(listPublicBookingWorkerEmails());
  return listAssignableWorkerEmails().filter((email) => !publicWorkers.has(email));
};

const findPublicBookingWorkerForSlot = async (
  dateIso: string,
  time: string,
  durationMinutes: number,
): Promise<string | null> => {
  for (const workerEmail of listPublicBookingWorkerEmails()) {
    const availableSlots = await getAvailableSlotsForDate(
      dateIso,
      durationMinutes,
      1,
      workerEmail,
      false,
      [],
    );

    if (availableSlots.includes(time)) {
      return workerEmail;
    }
  }

  return null;
};

const buildAdminMagicLinkEmailHtml = (magicLink: string): string => {
  const safeLink = escapeHtml(magicLink);

  return `
    <div style="background:#fcf3ea;padding:24px;font-family:Inter,Segoe UI,Roboto,Arial,sans-serif;color:#3b2f2a;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;background:#fff9f4;border-radius:16px;overflow:hidden;border:1px solid #e8d8c9;">
        <tr>
          <td style="background:linear-gradient(135deg,#c97b63 0%,#d9a441 100%);padding:24px;">
            <p style="margin:0 0 6px;color:#fff6ee;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;">Arena Studio</p>
            <h1 style="margin:0;color:#ffffff;font-size:22px;line-height:1.25;">Acceso temporal gestión</h1>
          </td>
        </tr>
        <tr>
          <td style="padding:24px;">
            <p style="margin:0 0 12px;font-size:15px;line-height:1.5;">Has solicitado acceso al panel de gestión.</p>
            <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#7a675d;">Este enlace caduca en 15 minutos.</p>

            <a href="${safeLink}" style="display:inline-block;padding:12px 18px;border-radius:999px;background:linear-gradient(90deg,#c97b63 0%,#d9a441 100%);color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;">Entrar como admin</a>

            <p style="margin:18px 0 0;font-size:12px;line-height:1.5;color:#7a675d;word-break:break-all;">Si el botón no funciona, copia y pega este enlace:<br />${safeLink}</p>
          </td>
        </tr>
      </table>
    </div>
  `;
};

app.use(express.json());
app.use((req, _res, next) => {
  rememberPublicBaseUrlFromRequest(req);
  next();
});

app.post('/api/auth/register', (req, res) => {
  seedAuthUsers();

  const email = `${req.body?.email ?? ''}`.trim().toLowerCase();
  const username = `${req.body?.username ?? ''}`.trim();
  const password = `${req.body?.password ?? ''}`;
  const usernameLower = username.toLowerCase();

  const isValidEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);

  if (!email || !username || !password) {
    return res
      .status(400)
      .json({ ok: false, error: 'Email, usuario y contraseña son obligatorios.' });
  }

  if (!isValidEmail) {
    return res.status(400).json({ ok: false, error: 'El email no tiene un formato válido.' });
  }

  if (username.length < 3 || username.length > 40) {
    return res
      .status(400)
      .json({ ok: false, error: 'El usuario debe tener entre 3 y 40 caracteres.' });
  }

  if (password.length < 8) {
    return res
      .status(400)
      .json({ ok: false, error: 'La contraseña debe tener al menos 8 caracteres.' });
  }

  if (!/[A-Z]/.test(password)) {
    return res
      .status(400)
      .json({ ok: false, error: 'La contraseña debe incluir al menos una mayúscula.' });
  }

  if (!/[^A-Za-z0-9]/.test(password)) {
    return res
      .status(400)
      .json({ ok: false, error: 'La contraseña debe incluir al menos un carácter especial.' });
  }

  if (usersByEmail.has(email)) {
    if (email === adminOwnerEmail) {
      return res.status(409).json({
        ok: false,
        error: 'Ese email está reservado para superadmin. Inicia sesión con el usuario admin.',
      });
    }

    return res.status(409).json({ ok: false, error: 'Ya existe una cuenta con ese email.' });
  }

  if (usersByUsername.has(usernameLower)) {
    return res.status(409).json({ ok: false, error: 'Ese nombre de usuario ya está en uso.' });
  }

  const role = getRoleForEmail(email);

  const user: AppUser = {
    id: buildUserId(),
    email,
    username,
    usernameLower,
    passwordHash: hashPassword(password),
    role,
    createdAtIso: new Date().toISOString(),
    tracking: createDefaultTrackingInfo(),
  };

  upsertUser(user);

  const maxAgeSeconds = 60 * 60 * 24 * 7;
  const expiresAt = Date.now() + maxAgeSeconds * 1000;
  const token = createAuthSessionToken(user, expiresAt);

  res.setHeader('Set-Cookie', buildAuthCookieValue(token, maxAgeSeconds));

  return res.status(200).json({
    ok: true,
    user: {
      email: user.email,
      username: user.username,
      role: user.role,
    },
  });
});

app.post('/api/auth/login', (req, res) => {
  seedAuthUsers();

  const identity = `${req.body?.identity ?? ''}`;
  const password = `${req.body?.password ?? ''}`;

  if (!identity.trim() || !password) {
    return res
      .status(400)
      .json({ ok: false, error: 'Usuario/email y contraseña son obligatorios.' });
  }

  const user = getUserByIdentity(identity);

  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ ok: false, error: 'Credenciales inválidas.' });
  }

  const maxAgeSeconds = 60 * 60 * 24 * 7;
  const expiresAt = Date.now() + maxAgeSeconds * 1000;
  const token = createAuthSessionToken(user, expiresAt);

  res.setHeader('Set-Cookie', buildAuthCookieValue(token, maxAgeSeconds));

  return res.status(200).json({
    ok: true,
    user: {
      email: user.email,
      username: user.username,
      role: user.role,
    },
  });
});

app.get('/api/auth/session', (req, res) => {
  const session = getAuthSession(req.headers.cookie);
  const user = session.email ? usersByEmail.get(session.email) : undefined;

  return res.status(200).json({
    ok: true,
    isAuthenticated: session.isAuthenticated,
    isAdmin: session.isAdmin,
    email: session.email,
    username: session.username,
    role: session.role,
    permissions: user?.permissions ?? [],
  });
});

app.get('/api/empleado/fichaje', (req, res) => {
  seedAuthUsers();
  const session = getAuthSession(req.headers.cookie);

  if (!session.isAuthenticated || session.role !== 'admin') {
    return res.status(403).json({ ok: false, error: 'Solo empleados autorizados pueden fichar.' });
  }

  const user = usersByEmail.get(session.email);

  if (!user) {
    return res.status(404).json({ ok: false, error: 'Usuario no encontrado.' });
  }

  const tracking = normalizeTrackingInfo(user.tracking);

  return res.status(200).json({
    ok: true,
    tracking: {
      workStatus: tracking.workStatus,
      lastCheckInIso: tracking.lastCheckInIso,
      lastCheckOutIso: tracking.lastCheckOutIso,
    },
  });
});

app.post('/api/empleado/fichaje', (req, res) => {
  seedAuthUsers();
  const session = getAuthSession(req.headers.cookie);

  if (!session.isAuthenticated || session.role !== 'admin') {
    return res.status(403).json({ ok: false, error: 'Solo empleados autorizados pueden fichar.' });
  }

  const user = usersByEmail.get(session.email);

  if (!user) {
    return res.status(404).json({ ok: false, error: 'Usuario no encontrado.' });
  }

  const action = `${req.body?.action ?? ''}`.trim() as EmployeeTrackingAction;
  const note = `${req.body?.note ?? ''}`.trim().slice(0, 160);

  if (!['check_in', 'check_out'].includes(action)) {
    return res.status(400).json({ ok: false, error: 'Acción de fichaje inválida.' });
  }

  const nowIso = new Date().toISOString();
  const currentTracking = normalizeTrackingInfo(user.tracking);
  const nextTracking = resolveNextTrackingState(currentTracking, action, note, nowIso);

  if (!nextTracking) {
    return res.status(400).json({ ok: false, error: 'No se pudo aplicar el fichaje.' });
  }

  upsertUser({
    ...user,
    tracking: nextTracking,
  });

  return res.status(200).json({
    ok: true,
    tracking: {
      workStatus: nextTracking.workStatus,
      lastCheckInIso: nextTracking.lastCheckInIso,
      lastCheckOutIso: nextTracking.lastCheckOutIso,
    },
  });
});

app.post('/api/auth/logout', (_req, res) => {
  res.setHeader('Set-Cookie', clearAuthCookies());

  return res.status(200).json({ ok: true });
});

app.post('/api/cliente/registro', async (req, res) => {
  const nombre = `${req.body?.nombre ?? ''}`.trim();
  const apellidos = `${req.body?.apellidos ?? ''}`.trim();
  const fechaNacimientoRaw = `${req.body?.fechaNacimiento ?? ''}`.trim();
  const fechaNacimiento = normalizeBirthDateIso(req.body?.fechaNacimiento);
  const telefono = `${req.body?.telefono ?? ''}`.trim();
  const email = `${req.body?.email ?? ''}`.trim().toLowerCase();
  const password = `${req.body?.password ?? ''}`.trim();

  if (isFutureBirthDateIso(fechaNacimientoRaw)) {
    return res.status(400).json({
      ok: false,
      error: 'La fecha de nacimiento no puede ser posterior a hoy.',
    });
  }

  if (!nombre || !apellidos || !telefono || !email || !password) {
    return res.status(400).json({
      ok: false,
      error: 'Nombre, apellidos, teléfono, email y contraseña son obligatorios.',
    });
  }

  const isValidEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  if (!isValidEmail) {
    return res.status(400).json({ ok: false, error: 'El email no tiene un formato válido.' });
  }

  const phoneRegex = /^\d{9,}$/;
  if (!phoneRegex.test(telefono)) {
    return res.status(400).json({ ok: false, error: 'El teléfono debe tener al menos 9 dígitos.' });
  }

  const existingWithEmail = Array.from(clientCardsById.values()).find(
    (card) => card.email === email,
  );

  if (existingWithEmail) {
    return res.status(409).json({ ok: false, error: 'Ya existe una cuenta con ese email.' });
  }

  try {
    const fullName = `${nombre} ${apellidos}`;
    const passwordHash = hashPassword(password);

    const card: ClientCardItem = {
      id: buildClientCardId(),
      fullName,
      email,
      phone: telefono,
      birthDateIso: fechaNacimiento,
      notes: '',
      createdAtIso: new Date().toISOString(),
      createdByEmail: 'cliente-auto-registro',
      treatments: [],
      passwordHash,
    };

    const normalizedCard = normalizeClientCard(card);
    await saveClientCardToDb(normalizedCard);
    clientCardsById.set(card.id, normalizedCard);
    void persistClientCardsToDisk();

    return res.status(200).json({
      ok: true,
      message: '¡Cuenta creada exitosamente! Ya puedes iniciar sesión.',
      id: card.id,
    });
  } catch (error: unknown) {
    console.error('Error al registrar cliente:', error);
    return res
      .status(500)
      .json({ ok: false, error: 'Error al crear la cuenta. Intenta de nuevo.' });
  }
});

// Helper function to generate recovery token
function generateRecoveryToken(email: string): string {
  const secret = process.env['ADMIN_MAGIC_SECRET'] || 'secret-key';
  const expiresAt = Date.now() + 15 * 60 * 1000; // 15 minutes
  const tokenData = `${email}:${expiresAt}`;

  // Simple HMAC-like token generation
  const crypto = require('crypto');
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(tokenData);
  const token = hmac.digest('hex');

  clientRecoveryTokens.set(token, { email, expiresAt });

  return token;
}

// Helper function to validate recovery token
function validateRecoveryToken(token: string): { email: string } | null {
  const tokenData = clientRecoveryTokens.get(token);

  if (!tokenData) {
    return null;
  }

  if (Date.now() > tokenData.expiresAt) {
    clientRecoveryTokens.delete(token);
    return null;
  }

  return { email: tokenData.email };
}

// POST /api/cliente/solicitar-recuperacion
app.post('/api/cliente/solicitar-recuperacion', async (req, res) => {
  try {
    const { email } = req.body;

    if (!email || typeof email !== 'string' || !email.trim()) {
      return res.status(400).json({ ok: false, error: 'Email es requerido' });
    }

    const emailLower = email.toLowerCase().trim();

    // Check if client exists
    const client = Array.from(clientCardsById.values()).find(
      (c) => c.email && c.email.toLowerCase() === emailLower,
    );

    if (!client) {
      // Don't reveal if email exists (security best practice)
      return res.status(200).json({
        ok: true,
        message:
          'Si la cuenta existe, recibirás un email con las instrucciones para recuperar tu contraseña.',
      });
    }

    // Generate recovery token
    const token = generateRecoveryToken(emailLower);
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const recoveryLink = `${baseUrl}/cliente/recuperar?token=${encodeURIComponent(token)}`;

    // Send recovery email
    const emailHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <h2 style="color: #27180f; border-bottom: 3px solid #c97b63; padding-bottom: 10px;">Recuperar Contraseña</h2>
        
        <p style="color: #333; font-size: 16px; margin: 20px 0;">
          Hemos recibido una solicitud para recuperar tu contraseña. Haz clic en el botón de abajo para crear una nueva contraseña.
        </p>

        <div style="text-align: center; margin: 30px 0;">
          <a href="${recoveryLink}" style="background-color: #c97b63; color: white; padding: 12px 30px; text-decoration: none; border-radius: 4px; display: inline-block; font-weight: bold;">
            Recuperar Contraseña
          </a>
        </div>

        <p style="color: #666; font-size: 14px; margin: 20px 0;">
          O copia este enlace en tu navegador:<br>
          <span style="color: #c97b63; word-break: break-all;">${recoveryLink}</span>
        </p>

        <p style="color: #999; font-size: 12px; margin: 20px 0;">
          Este enlace expirará en 15 minutos.<br>
          Si no solicitaste recuperar tu contraseña, ignora este email.
        </p>

        <hr style="border: none; border-top: 1px solid #ddd; margin: 30px 0;">
        
        <div style="text-align: center; color: #999; font-size: 12px;">
          <p>© ${new Date().getFullYear()} Arena. Todos los derechos reservados.</p>
        </div>
      </div>
    `;

    const resendApiKey = process.env['RESEND_API_KEY'];
    const resendFromEmail = process.env['RESEND_FROM_EMAIL'] || 'noreply@arena.com';

    if (resendApiKey) {
      try {
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: resendFromEmail,
            to: emailLower,
            subject: 'Recupera tu contraseña - Arena',
            html: emailHtml,
          }),
        });

        if (!response.ok) {
          console.error('Error sending recovery email:', await response.text());
        }
      } catch (emailError) {
        console.error('Error sending recovery email:', emailError);
      }
    } else {
      console.warn('RESEND_API_KEY not configured, skipping email send');
    }

    return res.status(200).json({
      ok: true,
      message:
        'Si la cuenta existe, recibirás un email con las instrucciones para recuperar tu contraseña.',
    });
  } catch (error: unknown) {
    console.error('Error al solicitar recuperación:', error);
    return res
      .status(500)
      .json({ ok: false, error: 'Error al procesar la solicitud. Intenta de nuevo.' });
  }
});

// POST /api/cliente/resetear-contraseña
app.post('/api/cliente/resetear-contraseña', async (req, res) => {
  try {
    const { token, password } = req.body;

    if (!token || typeof token !== 'string') {
      return res.status(400).json({ ok: false, error: 'Token inválido o expirado' });
    }

    if (!password || typeof password !== 'string' || password.length < 8) {
      return res
        .status(400)
        .json({ ok: false, error: 'La contraseña debe tener al menos 8 caracteres' });
    }

    // Validate recovery token
    const tokenData = validateRecoveryToken(token);

    if (!tokenData) {
      return res.status(401).json({ ok: false, error: 'Token inválido o expirado' });
    }

    // Find client by email
    const client = Array.from(clientCardsById.values()).find(
      (c) => c.email && c.email.toLowerCase() === tokenData.email.toLowerCase(),
    );

    if (!client) {
      return res.status(404).json({ ok: false, error: 'Cuenta no encontrada' });
    }

    // Hash new password
    const passwordHash = await hashPassword(password);

    // Update client
    client.passwordHash = passwordHash;
    clientCardsById.set(client.id, client);

    // Persist to disk
    const clientCardsFile = join(runtimeDataDir, 'cliente-cards.json');
    writeFileSync(clientCardsFile, JSON.stringify(Array.from(clientCardsById.values()), null, 2));

    // Persist to DB if configured
    await saveClientCardToDb(client);

    // Invalidate token
    clientRecoveryTokens.delete(token);

    return res.status(200).json({
      ok: true,
      message:
        '¡Contraseña actualizada exitosamente! Ya puedes iniciar sesión con tu nueva contraseña.',
    });
  } catch (error: unknown) {
    console.error('Error al resetear contraseña:', error);
    return res
      .status(500)
      .json({ ok: false, error: 'Error al actualizar la contraseña. Intenta de nuevo.' });
  }
});

const createClientSessionToken = (email: string, expiresAtMs: number): string => {
  const payload = toBase64Url(
    JSON.stringify({
      email,
      role: 'client',
      exp: expiresAtMs,
    }),
  );
  const signature = signAuthTokenValue(payload);

  return `${payload}.${signature}`;
};

const getClientSession = (
  cookieHeader: string | undefined,
): { isAuthenticated: boolean; email: string; card: ClientCardItem | null } => {
  const sessionToken = getCookieValue(cookieHeader, clientCookieName);

  if (!sessionToken) {
    return { isAuthenticated: false, email: '', card: null };
  }

  const verified = verifyAuthSessionToken(sessionToken);

  if (!verified || verified.role !== 'client') {
    return { isAuthenticated: false, email: '', card: null };
  }

  const card = Array.from(clientCardsById.values()).find(
    (item) => item.email.toLowerCase() === verified.email,
  );

  if (!card) {
    return { isAuthenticated: false, email: '', card: null };
  }

  return {
    isAuthenticated: true,
    email: verified.email,
    card,
  };
};

const getAlertSession = (
  cookieHeader: string | undefined,
): { isAuthenticated: boolean; email: string; card: ClientCardItem | null } => {
  const clientSession = getClientSession(cookieHeader);

  if (clientSession.isAuthenticated) {
    return clientSession;
  }

  const authSession = getAuthSession(cookieHeader);

  if (!authSession.isAuthenticated || authSession.role !== 'client') {
    return { isAuthenticated: false, email: '', card: null };
  }

  const card = Array.from(clientCardsById.values()).find(
    (item) => item.email.toLowerCase() === authSession.email.toLowerCase(),
  );

  return {
    isAuthenticated: true,
    email: authSession.email,
    card: card ?? null,
  };
};

const buildClientCookieValue = (token: string, maxAgeSeconds: number): string => {
  const secureFlag = process.env['NODE_ENV'] === 'production' ? '; Secure' : '';

  return `${clientCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secureFlag}`;
};

const clearClientCookie = (): string => {
  const secureFlag = process.env['NODE_ENV'] === 'production' ? '; Secure' : '';
  return `${clientCookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`;
};

app.post('/api/cliente/login', (req, res) => {
  seedAuthUsers();
  const email = `${req.body?.email ?? req.body?.identity ?? ''}`.trim().toLowerCase();
  const password = `${req.body?.password ?? ''}`;

  if (!email || !password) {
    return res
      .status(400)
      .json({ ok: false, error: 'Email/nombre y contraseña son obligatorios.' });
  }

  // Buscar cliente por email exacto O por nombre
  const client = Array.from(clientCardsById.values()).find(
    (item) => item.email.toLowerCase() === email || item.fullName.toLowerCase().startsWith(email),
  );

  if (!client?.passwordHash || !verifyPassword(password, client.passwordHash)) {
    return res.status(401).json({ ok: false, error: 'Credenciales inválidas.' });
  }

  const maxAgeSeconds = 60 * 60 * 24 * 7;
  const token = createClientSessionToken(
    client.email.toLowerCase(),
    Date.now() + maxAgeSeconds * 1000,
  );

  res.setHeader('Set-Cookie', buildClientCookieValue(token, maxAgeSeconds));

  return res.status(200).json({
    ok: true,
    client: {
      id: client.id,
      fullName: client.fullName,
      email: client.email,
    },
  });
});

app.get('/api/cliente/session', (req, res) => {
  seedAuthUsers();
  const session = getClientSession(req.headers.cookie);

  return res.status(200).json({
    ok: true,
    isAuthenticated: session.isAuthenticated,
    client: session.card
      ? {
          id: session.card.id,
          fullName: session.card.fullName,
          email: session.card.email,
          phone: session.card.phone,
          birthDateIso: session.card.birthDateIso,
        }
      : null,
  });
});

app.post('/api/cliente/logout', (_req, res) => {
  seedAuthUsers();
  res.setHeader('Set-Cookie', clearClientCookie());
  return res.status(200).json({ ok: true });
});

app.get('/api/cliente/packs', (req, res) => {
  seedAuthUsers();
  const session = getClientSession(req.headers.cookie);

  if (!session.isAuthenticated || !session.card) {
    return res
      .status(401)
      .json({ ok: false, error: 'Debes iniciar sesión para ver tu historial.' });
  }

  return res.status(200).json({
    ok: true,
    client: {
      id: session.card.id,
      fullName: session.card.fullName,
      email: session.card.email,
    },
    treatments: session.card.treatments ?? [],
  });
});

app.get('/api/cliente/citas', async (req, res) => {
  seedAuthUsers();
  const session = getClientSession(req.headers.cookie);

  if (!session.isAuthenticated || !session.card) {
    return res
      .status(401)
      .json({ ok: false, error: 'Debes iniciar sesión para ver tu historial.' });
  }

  const normalizePhone = (value: string): string => `${value}`.replace(/\D/g, '');
  const clientCard = session.card;
  const cardEmail = `${clientCard.email ?? ''}`.trim().toLowerCase();
  const cardPhone = normalizePhone(clientCard.phone ?? '');

  try {
    const reservations = await listReservationsForAdmin();
    const nowMs = Date.now();

    const citas = reservations
      .filter((reservation) => reservation.adminStatus !== 'rejected')
      .filter((reservation) => {
        const parsedMeta = parseReservationMetaFromComments(reservation.additionalComments);
        const linkedClientId = parsedMeta.meta?.linkedClientId;

        if (linkedClientId && linkedClientId === clientCard.id) {
          return true;
        }

        const reservationEmail = `${reservation.customerEmail ?? ''}`.trim().toLowerCase();
        const reservationPhone = normalizePhone(reservation.customerPhone ?? '');

        if (cardEmail && reservationEmail && reservationEmail === cardEmail) {
          return true;
        }

        if (cardPhone && reservationPhone && reservationPhone === cardPhone) {
          return true;
        }

        return false;
      })
      .map((reservation) => {
        const parsedMeta = parseReservationMetaFromComments(reservation.additionalComments);
        const metaSummary = parsedMeta.meta ? getReservationMetaSummary(parsedMeta.meta) : null;
        const startMs = getReservationStartMs(reservation.dateIso, reservation.startTime);

        return {
          id: reservation.id,
          dateIso: reservation.dateIso,
          startTime: reservation.startTime,
          endTime: reservation.endTime,
          appointmentTypeName: metaSummary?.appointmentTypeName || reservation.appointmentTypeName,
          isUpcoming: startMs !== null ? startMs >= nowMs : false,
          adminStatus: reservation.adminStatus,
          createdAtIso: reservation.createdAtIso,
        };
      })
      .sort((left, right) => {
        const leftMs = getReservationStartMs(left.dateIso, left.startTime) ?? 0;
        const rightMs = getReservationStartMs(right.dateIso, right.startTime) ?? 0;
        return rightMs - leftMs;
      });

    return res.status(200).json({
      ok: true,
      client: {
        id: clientCard.id,
        fullName: clientCard.fullName,
        email: clientCard.email,
      },
      citas,
    });
  } catch (error) {
    console.error('Error listando citas de cliente:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo cargar el historial de citas.' });
  }
});

app.post('/api/cliente/alertas', async (req, res) => {
  seedAuthUsers();
  const session = getAlertSession(req.headers.cookie);

  if (!session.isAuthenticated) {
    return res.status(401).json({ ok: false, error: 'Debes iniciar sesión para crear alertas.' });
  }

  const { dateIso, startTime, endTime, appointmentTypeName } = req.body ?? {};

  if (!dateIso || !startTime || !endTime || !appointmentTypeName) {
    return res.status(400).json({ ok: false, error: 'Faltan datos obligatorios.' });
  }

  try {
    const existingAlerts = await getAlertsByClientEmail(session.email);

    if (existingAlerts.length >= 5) {
      return res.status(409).json({
        ok: false,
        error: 'Ya tienes el máximo de 5 alertas activas. Elimina una antes de crear otra.',
      });
    }

    const newAlert = await createAlert({
      clientEmail: session.email,
      dateIso,
      startTime,
      endTime,
      appointmentTypeName,
      status: 'active',
      approvalStatus: 'pending',
    });

    void notifyAdminWaitlistSignup({
      variant: 'slot_alert',
      customerName: session.card?.fullName?.trim() || session.email,
      customerPhone: session.card?.phone?.trim() || '-',
      customerEmail: session.email,
      appointmentTypeName: `${appointmentTypeName}`.trim(),
      dateIso: `${dateIso}`,
      time: `${startTime}`,
    });

    return res.status(201).json({ ok: true, alert: newAlert });
  } catch (error) {
    console.error('Error al crear alerta:', error);
    return res.status(500).json({ ok: false, error: 'Error al crear la alerta.' });
  }
});

app.get('/api/cliente/alertas', async (req, res) => {
  seedAuthUsers();
  const session = getAlertSession(req.headers.cookie);

  if (!session.isAuthenticated) {
    return res.status(401).json({ ok: false, error: 'Debes iniciar sesión para ver tus alertas.' });
  }

  try {
    const alerts = await getAlertsByClientEmail(session.email);
    return res.status(200).json({ ok: true, alerts });
  } catch (error) {
    console.error('Error al obtener alertas:', error);
    return res.status(500).json({ ok: false, error: 'Error al obtener las alertas.' });
  }
});

app.delete('/api/cliente/alertas/:id', async (req, res) => {
  seedAuthUsers();
  const session = getAlertSession(req.headers.cookie);

  if (!session.isAuthenticated) {
    return res
      .status(401)
      .json({ ok: false, error: 'Debes iniciar sesión para eliminar alertas.' });
  }

  const { id } = req.params;

  try {
    await deleteAlert(id);
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error al eliminar alerta:', error);
    return res.status(500).json({ ok: false, error: 'Error al eliminar la alerta.' });
  }
});

app.post('/api/admin/alertas/test', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const { clientEmail, dateIso, startTime, endTime, appointmentTypeName } = req.body ?? {};

  if (!clientEmail || !dateIso || !startTime || !endTime || !appointmentTypeName) {
    return res.status(400).json({ ok: false, error: 'Faltan datos obligatorios.' });
  }

  try {
    const alert = await createAlert({
      clientEmail: `${clientEmail}`.trim().toLowerCase(),
      dateIso,
      startTime,
      endTime,
      appointmentTypeName,
      status: 'active',
      approvalStatus: 'pending',
    });

    return res.status(201).json({ ok: true, alert });
  } catch (error) {
    console.error('Error creando alerta de test admin:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo crear la alerta de test.' });
  }
});

app.get('/api/admin/alertas/test', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const email = `${req.query['email'] ?? ''}`.trim().toLowerCase();

  if (!email) {
    return res.status(400).json({ ok: false, error: 'Email requerido.' });
  }

  try {
    const alerts = await getAlertsByClientEmail(email);
    return res.status(200).json({ ok: true, alerts });
  } catch (error) {
    console.error('Error listando alertas de test admin:', error);
    return res.status(500).json({ ok: false, error: 'No se pudieron listar las alertas.' });
  }
});

app.get('/api/admin/alertas', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(403).json({ ok: false, error: 'No autorizado.' });
  }

  const dateIso = `${req.query['dateIso'] ?? ''}`.trim();

  try {
    const alerts = await getAllAlerts();
    const filteredAlerts = dateIso ? alerts.filter((alert) => alert.dateIso === dateIso) : alerts;

    return res.status(200).json({ ok: true, alerts: filteredAlerts });
  } catch (error) {
    console.error('Error listando alertas admin:', error);
    return res.status(500).json({ ok: false, error: 'No se pudieron listar las alertas.' });
  }
});

app.patch('/api/admin/alertas/:id/aprobar', async (req, res) => {
  const session = isSuperadminRequest(req.headers.cookie);

  if (!session.isSuperadmin) {
    return res.status(403).json({ ok: false, error: 'Solo la superadmin puede aprobar alertas.' });
  }

  const alertId = `${req.params['id'] ?? ''}`.trim();

  if (!alertId) {
    return res.status(400).json({ ok: false, error: 'ID de alerta requerido.' });
  }

  try {
    const alert = await getAlertById(alertId);

    if (!alert || alert.status !== 'active') {
      return res.status(404).json({ ok: false, error: 'La alerta no existe o ya no está activa.' });
    }

    await updateAlertApprovalStatus(alertId, 'approved', session.email);

    const durationMinutes = getAlertDurationMinutes(alert);
    const availableSlots = await getAvailableSlotsForDate(
      alert.dateIso,
      durationMinutes,
      getMaxConcurrentPublicReservationsForSlot(),
    );
    const slotIsAvailable = availableSlots.includes(alert.startTime);

    if (slotIsAvailable) {
      const sendOk = await sendAlertNotificationToClient(alert);

      if (sendOk) {
        await updateAlertStatus(alertId, 'completed');
      }
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error aprobando alerta:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo aprobar la alerta.' });
  }
});

app.patch('/api/admin/alertas/:id/rechazar', async (req, res) => {
  const session = isSuperadminRequest(req.headers.cookie);

  if (!session.isSuperadmin) {
    return res.status(403).json({ ok: false, error: 'Solo la superadmin puede rechazar alertas.' });
  }

  const alertId = `${req.params['id'] ?? ''}`.trim();

  if (!alertId) {
    return res.status(400).json({ ok: false, error: 'ID de alerta requerido.' });
  }

  try {
    const alert = await getAlertById(alertId);

    if (!alert || alert.status !== 'active') {
      return res.status(404).json({ ok: false, error: 'La alerta no existe o ya no está activa.' });
    }

    await updateAlertApprovalStatus(alertId, 'rejected', session.email);
    await updateAlertStatus(alertId, 'cancelled');

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error rechazando alerta:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo rechazar la alerta.' });
  }
});

app.get('/api/promociones/validar', async (req, res) => {
  const appointmentTypeName = `${req.query['appointmentTypeName'] ?? ''}`;
  const amount = Number(req.query['amountEuro'] ?? getPackPriceByName(appointmentTypeName));
  const result = await validatePromoCode(req.query['code'], amount);
  return result.ok ? res.status(200).json(result) : res.status(400).json(result);
});

app.get('/api/admin/promociones', async (req, res) => {
  if (!isAdminRequest(req.headers.cookie).isAdmin) return res.status(401).json({ ok: false, error: 'No autorizado.' });
  await ensurePromoCodesLoaded();
  return res.json({ ok: true, promociones: Array.from(promoCodesByCode.values()) });
});
app.post('/api/admin/promociones', async (req, res) => {
  if (!isAdminRequest(req.headers.cookie).isAdmin) return res.status(401).json({ ok: false, error: 'No autorizado.' });
  await ensurePromoCodesLoaded();
  const promo = normalizePromoRecord({ ...req.body, id: randomBytes(8).toString('hex'), usageCount: 0,
    createdAtIso: new Date().toISOString(), updatedAtIso: new Date().toISOString() });
  if (!promo) return res.status(400).json({ ok: false, error: 'Datos de promoción inválidos.' });
  if (promoCodesByCode.has(promo.code)) return res.status(409).json({ ok: false, error: 'El código ya existe.' });
  promoCodesByCode.set(promo.code, promo); await persistPromoCodes();
  return res.status(201).json({ ok: true, promocion: promo });
});
app.patch('/api/admin/promociones/:code', async (req, res) => {
  if (!isAdminRequest(req.headers.cookie).isAdmin) return res.status(401).json({ ok: false, error: 'No autorizado.' });
  await ensurePromoCodesLoaded();
  const key = normalizePromoCode(req.params['code']); const existing = promoCodesByCode.get(key);
  if (!existing) return res.status(404).json({ ok: false, error: 'Promoción no encontrada.' });
  const promo = normalizePromoRecord({ ...existing, ...req.body, code: key, usageCount: existing.usageCount,
    updatedAtIso: new Date().toISOString() });
  if (!promo) return res.status(400).json({ ok: false, error: 'Datos de promoción inválidos.' });
  promoCodesByCode.set(key, promo); await persistPromoCodes();
  return res.json({ ok: true, promocion: promo });
});
app.delete('/api/admin/promociones/:code', async (req, res) => {
  if (!isAdminRequest(req.headers.cookie).isAdmin) return res.status(401).json({ ok: false, error: 'No autorizado.' });
  await ensurePromoCodesLoaded(); const key = normalizePromoCode(req.params['code']);
  if (!promoCodesByCode.delete(key)) return res.status(404).json({ ok: false, error: 'Promoción no encontrada.' });
  await persistPromoCodes();
  if (promoCodesPool) {
    await promoCodesPool.query('DELETE FROM promo_codes WHERE code = $1', [key]);
  }
  return res.json({ ok: true });
});

app.post('/api/admin/request-link', async (req, res) => {
  const email = `${req.body?.email ?? ''}`.trim().toLowerCase();
  const isProd = process.env['NODE_ENV'] === 'production';

  if (!email) {
    return res.status(200).json({
      ok: true,
      message: 'Si el correo está autorizado, recibirás un enlace de acceso.',
    });
  }

  if (email !== adminOwnerEmail) {
    return res.status(200).json({
      ok: true,
      message: 'Si el correo está autorizado, recibirás un enlace de acceso.',
    });
  }

  const apiKey = process.env['RESEND_API_KEY'];
  const fromEmail = process.env['RESEND_FROM_EMAIL'] ?? 'onboarding@resend.dev';

  if (!apiKey || !adminMagicSecret) {
    if (!isProd) {
      return res.status(200).json({
        ok: true,
        message:
          'No se pudo enviar email en local. Configura ADMIN_MAGIC_SECRET para usar enlace temporal.',
      });
    }

    return res.status(500).json({
      ok: false,
      error: 'Configuración de envío admin incompleta en servidor.',
    });
  }

  const expiresAt = Date.now() + 15 * 60 * 1000;
  const token = createAdminMagicToken(email, expiresAt);
  const baseUrl = getPublicAppBaseUrl();
  const magicLink = `${baseUrl}/api/admin/verify?token=${encodeURIComponent(token)}`;

  try {
    const resend = new Resend(apiKey);
    const emailTarget = resolveEmailRecipient(email);
    const sendResult = await resend.emails.send({
      from: fromEmail,
      to: emailTarget,
      subject: 'Acceso admin temporal - Arena Studio',
      html: buildAdminMagicLinkEmailHtml(magicLink),
    });

    if (sendResult.error) {
      throw new Error(sendResult.error.message || 'Resend rechazó el envío del acceso admin.');
    }

    return res.status(200).json({
      ok: true,
      message: 'Si el correo está autorizado, recibirás un enlace de acceso.',
    });
  } catch (error) {
    console.error('Error enviando enlace admin:', error);

    if (!isProd) {
      return res.status(200).json({
        ok: true,
        message:
          'No se pudo enviar email en local. Usa el enlace temporal mostrado para continuar.',
        devMagicLink: magicLink,
      });
    }

    return res.status(500).json({
      ok: false,
      error: 'No se pudo enviar el enlace de acceso admin.',
    });
  }
});

app.get('/api/admin/verify', (req, res) => {
  seedAuthUsers();

  const token = `${req.query['token'] ?? ''}`;
  const verified = verifyAdminMagicToken(token);

  if (!verified || verified.email !== adminOwnerEmail) {
    return res.status(401).send('Enlace inválido o caducado.');
  }

  const user = usersByEmail.get(adminOwnerEmail);

  if (!user) {
    return res.status(500).send('No se pudo crear sesión de superadmin.');
  }

  const secureFlag = process.env['NODE_ENV'] === 'production' ? '; Secure' : '';
  const maxAgeSeconds = 60 * 60 * 24 * 7;
  const authToken = createAuthSessionToken(user, Date.now() + maxAgeSeconds * 1000);

  res.setHeader('Set-Cookie', [
    buildAuthCookieValue(authToken, maxAgeSeconds),
    `${adminCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${secureFlag}`,
  ]);

  const redirectUrl = process.env['ADMIN_REDIRECT_URL'] ?? '/admin';
  return res.redirect(302, redirectUrl);
});

app.get('/api/admin/session', (req, res) => {
  const session = getAuthSession(req.headers.cookie);

  return res.status(200).json({
    ok: true,
    isAuthenticated: session.isAuthenticated,
    isAdmin: session.isAdmin,
    email: session.email,
    username: session.username,
    role: session.role,
  });
});

app.get('/api/health', (_req, res) => {
  return res.status(200).json({
    ok: true,
    status: notificationsDegradedMode ? 'degraded' : 'healthy',
    notificationsMode: notificationsDegradedMode ? 'degraded' : 'normal',
    startedAtIso: serverStartedAtIso,
    nowIso: new Date().toISOString(),
  });
});

app.get('/api/admin/debug/persistencia', async (req, res) => {
  seedAuthUsers();

  if (!isPersistenceDebugAllowed(req)) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const pool = getDatabasePoolForIntegrations();

  if (!pool) {
    return res.status(500).json({
      ok: false,
      error: 'La conexión a base de datos no está disponible en este entorno.',
      dbTarget: getDatabaseTargetLabel(),
      nodeEnv: process.env['NODE_ENV'] ?? 'undefined',
      fallbackFlag: process.env['ALLOW_MEMORY_RESERVAS_FALLBACK'] === 'true',
    });
  }

  try {
    const [usersCount, cardsCount, stockCount, cierresCount, dailyCount, latestStock] =
      await Promise.all([
        pool.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM app_users'),
        pool.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM client_cards'),
        pool.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM stock_products'),
        pool.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM cierre_caja_entries'),
        pool.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM daily_payment_summaries'),
        pool.query<{
          id: string;
          product_name: string;
          brand: string;
          quantity: number;
          price: string;
          created_at: string;
        }>(
          `
          SELECT id, product_name, brand, quantity, price, created_at
          FROM stock_products
          ORDER BY created_at DESC
          LIMIT 10
          `,
        ),
      ]);

    return res.status(200).json({
      ok: true,
      dbTarget: getDatabaseTargetLabel(),
      nodeEnv: process.env['NODE_ENV'] ?? 'undefined',
      fallbackFlag: process.env['ALLOW_MEMORY_RESERVAS_FALLBACK'] === 'true',
      counts: {
        appUsers: usersCount.rows[0]?.n ?? 0,
        clientCards: cardsCount.rows[0]?.n ?? 0,
        stockProducts: stockCount.rows[0]?.n ?? 0,
        cierresCaja: cierresCount.rows[0]?.n ?? 0,
        dailyPaymentSummaries: dailyCount.rows[0]?.n ?? 0,
      },
      latestStockProducts: latestStock.rows.map((row) => ({
        id: row.id,
        productName: row.product_name,
        brand: row.brand,
        quantity: Number(row.quantity) || 0,
        price: Number(row.price) || 0,
        createdAtIso: new Date(row.created_at).toISOString(),
      })),
    });
  } catch (error) {
    console.error('[debug/persistencia] Error leyendo estado de DB:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo leer el estado de persistencia en DB.',
      detail: error instanceof Error ? error.message : 'Error desconocido',
      dbTarget: getDatabaseTargetLabel(),
      nodeEnv: process.env['NODE_ENV'] ?? 'undefined',
    });
  }
});

app.get('/api/admin/identificacion-usuarios', (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const users = Array.from(usersByEmail.values())
    .map((user) => ({
      email: user.email,
      username: user.username,
      role: getEffectiveUserRole(user),
    }))
    .filter((user) => user.role === 'superadmin' || user.role === 'admin')
    .sort((a, b) => {
      if (a.role === b.role) {
        return a.username.localeCompare(b.username);
      }

      if (a.role === 'superadmin') return -1;
      if (b.role === 'superadmin') return 1;
      return 0;
    });

  return res.status(200).json({ ok: true, users });
});

app.get('/api/admin/almacen', (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const products = Array.from(stockProductsById.values())
    .map((product) => normalizeStockProduct(product))
    .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));

  return res.status(200).json({ ok: true, products });
});

app.get('/api/admin/almacen/sales', (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const sales = Array.from(stockSalesById.values())
    .map((sale) => normalizeStockSale(sale))
    .sort((a, b) => b.soldAtIso.localeCompare(a.soldAtIso));

  return res.status(200).json({ ok: true, sales });
});

app.get('/api/admin/almacen/movements', (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const movements = Array.from(stockMovementsById.values())
    .filter((movement) => Date.parse(movement.createdAtIso) >= cutoff)
    .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));

  return res.status(200).json({ ok: true, movements });
});

app.post('/api/admin/almacen', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const productName = `${req.body?.productName ?? ''}`.trim();
  const brand = `${req.body?.brand ?? ''}`.trim();
  const color = `${req.body?.color ?? ''}`.trim();
  const quantity = Number(req.body?.quantity ?? NaN);
  const priceRaw = `${req.body?.price ?? ''}`.trim().replace(',', '.');
  const price = priceRaw === '' ? 0 : Number(priceRaw);
  const isSellable = Boolean(req.body?.isSellable);

  if (!productName || !brand) {
    return res.status(400).json({
      ok: false,
      error: 'Nombre del producto y marca son obligatorios.',
    });
  }

  if (!Number.isFinite(quantity) || quantity < 0) {
    return res.status(400).json({
      ok: false,
      error: 'La cantidad debe ser un número válido igual o mayor que 0.',
    });
  }

  if (!Number.isFinite(price) || price < 0) {
    return res.status(400).json({
      ok: false,
      error: 'El precio debe ser un número válido igual o mayor que 0.',
    });
  }

  const product = normalizeStockProduct({
    id: buildStockProductId(),
    productName,
    brand,
    color,
    quantity,
    price,
    isSellable,
    createdAtIso: new Date().toISOString(),
    createdByEmail: session.email,
  });

  try {
    await saveStockProductToDb(product);
  } catch (error) {
    console.error('Error persistiendo producto de almacén en DB:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo guardar el producto en base de datos. Intenta de nuevo.',
    });
  }

  stockProductsById.set(product.id, product);
  recordStockMovement(product, 0, product.quantity, 'alta_producto', session.email);
  void persistStockProductsToDisk();
  console.log(`[persistencia] stock guardado en DB id=${product.id}`);

  return res.status(200).json({ ok: true, product });
});

app.patch('/api/admin/almacen/:id', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const id = `${req.params['id'] ?? ''}`.trim();
  const productName = `${req.body?.productName ?? ''}`.trim();
  const priceRaw = `${req.body?.price ?? ''}`.trim().replace(',', '.');
  const price = priceRaw === '' ? 0 : Number(priceRaw);
  const hasQuantity =
    req.body?.quantity !== undefined && req.body?.quantity !== null && `${req.body.quantity}`.trim() !== '';
  const quantity = hasQuantity ? Number(`${req.body.quantity}`.trim()) : NaN;
  const sellableRaw = req.body?.isSellable;
  const isSellable =
    typeof sellableRaw === 'string'
      ? ['1', 'true', 'yes', 'si', 'sí'].includes(sellableRaw.trim().toLowerCase())
      : Boolean(sellableRaw);

  if (!id) {
    return res.status(400).json({ ok: false, error: 'ID de producto inválido.' });
  }

  if (!productName) {
    return res.status(400).json({ ok: false, error: 'El título del producto es obligatorio.' });
  }

  if (!Number.isFinite(price) || price < 0) {
    return res.status(400).json({
      ok: false,
      error: 'El precio debe ser un número válido igual o mayor que 0.',
    });
  }

  if (hasQuantity && (!Number.isInteger(quantity) || quantity < 0)) {
    return res.status(400).json({
      ok: false,
      error: 'La cantidad debe ser un número entero igual o mayor que 0.',
    });
  }

  const product = stockProductsById.get(id);

  if (!product) {
    return res.status(404).json({ ok: false, error: 'Producto no encontrado.' });
  }

  const updated = normalizeStockProduct({
    ...product,
    productName,
    price,
    quantity: hasQuantity ? quantity : product.quantity,
    isSellable,
  });

  try {
    await saveStockProductToDb(updated);
  } catch (error) {
    console.error('Error persistiendo edición de stock en DB:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo actualizar el producto en base de datos. Intenta de nuevo.',
    });
  }

  stockProductsById.set(id, updated);
  if (updated.quantity !== product.quantity) {
    recordStockMovement(updated, product.quantity, updated.quantity, 'ajuste', session.email);
  }
  void persistStockProductsToDisk();

  return res.status(200).json({ ok: true, product: normalizeStockProduct(updated) });
});

// ── Cierre de caja ─────────────────────────────────────────────────────────

app.patch('/api/admin/almacen/:id/quantity', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const { id } = req.params;
  const delta = Number(req.body?.delta ?? NaN);

  if (!Number.isFinite(delta) || !Number.isInteger(delta)) {
    return res.status(400).json({ ok: false, error: 'El delta debe ser un entero.' });
  }

  const product = stockProductsById.get(id);

  if (!product) {
    return res.status(404).json({ ok: false, error: 'Producto no encontrado.' });
  }

  const newQuantity = product.quantity + delta;

  if (newQuantity < 0) {
    return res.status(400).json({ ok: false, error: 'No hay suficiente stock.' });
  }

  const updated = { ...product, quantity: newQuantity };

  try {
    await saveStockProductToDb(updated);
  } catch (error) {
    console.error('Error persistiendo actualización de stock en DB:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo actualizar el stock en base de datos. Intenta de nuevo.',
    });
  }

  stockProductsById.set(id, updated);
  if (updated.quantity !== product.quantity) {
    recordStockMovement(updated, product.quantity, updated.quantity, 'ajuste', session.email);
  }
  void persistStockProductsToDisk();
  await triggerLowStockNotificationIfNeeded(updated, product.quantity);

  return res.status(200).json({ ok: true, product: normalizeStockProduct(updated) });
});

app.post('/api/admin/almacen/:id/sell', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const id = `${req.params['id'] ?? ''}`.trim();
  const units = Number(req.body?.units ?? NaN);
  const paymentMethod = `${req.body?.paymentMethod ?? ''}`.trim();
  const clientCardId = `${req.body?.clientCardId ?? ''}`.trim();
  const giftVoucherPaymentRaw =
    req.body?.giftVoucherPayment && typeof req.body.giftVoucherPayment === 'object'
      ? (req.body.giftVoucherPayment as { voucherId?: unknown; amountEuro?: unknown })
      : null;
  const giftVoucherId = `${giftVoucherPaymentRaw?.voucherId ?? ''}`.trim();
  const giftVoucherAmountRaw = Number(giftVoucherPaymentRaw?.amountEuro ?? 0);

  if (!id) {
    return res.status(400).json({ ok: false, error: 'ID de producto inválido.' });
  }

  if (!Number.isInteger(units) || units <= 0) {
    return res
      .status(400)
      .json({ ok: false, error: 'Las unidades deben ser un entero mayor que 0.' });
  }

  if (!Number.isFinite(giftVoucherAmountRaw) || giftVoucherAmountRaw < 0 || (giftVoucherAmountRaw > 0 && !giftVoucherId)) {
    return res.status(400).json({ ok: false, error: 'Importe de bono inválido.' });
  }

  if (giftVoucherAmountRaw > 0 && !clientCardId) {
    return res.status(400).json({ ok: false, error: 'Selecciona la ficha de la clienta para usar su bono.' });
  }

  if (giftVoucherAmountRaw === 0 && !['efectivo', 'tarjeta', 'bizum'].includes(paymentMethod)) {
    return res.status(400).json({
      ok: false,
      error: 'Método de pago debe ser "efectivo", "tarjeta" o "bizum".',
    });
  }

  if (clientCardId && !clientCardsById.has(clientCardId)) {
    return res.status(400).json({ ok: false, error: 'La ficha de clienta no es válida.' });
  }

  const product = stockProductsById.get(id);

  if (!product) {
    return res.status(404).json({ ok: false, error: 'Producto no encontrado.' });
  }

  if (!product.isSellable) {
    return res.status(400).json({ ok: false, error: 'Este producto no está marcado para vender.' });
  }

  if (product.quantity < units) {
    return res.status(400).json({ ok: false, error: 'No hay suficiente stock para esta venta.' });
  }

  const totalAmount = Number((product.price * units).toFixed(2));
  const voucherAmount = Number(giftVoucherAmountRaw.toFixed(2));
  const cashAmount = Number(Math.max(0, totalAmount - voucherAmount).toFixed(2));
  if (voucherAmount > totalAmount + 0.001) {
    return res.status(400).json({ ok: false, error: 'El bono no puede superar el total de la venta.' });
  }
  if (cashAmount > 0 && !['efectivo', 'tarjeta', 'bizum'].includes(paymentMethod)) {
    return res.status(400).json({ ok: false, error: 'Selecciona el método para el importe restante.' });
  }

  let redeemedVoucher: { clientId: string; voucherId: string; amountEuro: number } | null = null;
  if (voucherAmount > 0) {
    const redemption = await redeemClientGiftVoucher(
      clientCardId,
      giftVoucherId,
      voucherAmount,
      `Compra de ${product.productName} ×${units}`,
      session.email,
    );
    if (!redemption.ok) {
      const error = redemption.reason === 'insufficient'
        ? `Saldo insuficiente en el bono: ${(redemption.balanceEuro ?? 0).toFixed(2)} €.`
        : 'El bono no está disponible en la ficha seleccionada.';
      return res.status(409).json({ ok: false, error });
    }
    redeemedVoucher = { clientId: clientCardId, voucherId: giftVoucherId, amountEuro: voucherAmount };
  }

  const updated = normalizeStockProduct({
    ...product,
    quantity: product.quantity - units,
  });

  try {
    await saveStockProductToDb(updated);
  } catch (error) {
    if (redeemedVoucher) {
      await refundClientGiftVoucherRedemption(
        redeemedVoucher.clientId,
        redeemedVoucher.voucherId,
        redeemedVoucher.amountEuro,
        `Compra de ${product.productName} ×${units} fallida`,
        session.email,
      );
    }
    console.error('Error persistiendo venta de producto en DB:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo registrar la venta en base de datos. Intenta de nuevo.',
    });
  }

  stockProductsById.set(id, updated);
  recordStockMovement(updated, product.quantity, updated.quantity, 'venta', session.email);
  void persistStockProductsToDisk();
  await triggerLowStockNotificationIfNeeded(updated, product.quantity);

  const sale = normalizeStockSale({
    id: buildStockSaleId(),
    productId: updated.id,
    productName: updated.productName,
    clientCardId: clientCardId || undefined,
    soldUnits: units,
    unitPrice: updated.price,
    totalAmount,
    paymentMethod: cashAmount > 0
      ? paymentMethod as 'efectivo' | 'tarjeta' | 'bizum'
      : 'bono',
    soldByEmail: session.email,
    soldAtIso: new Date().toISOString(),
  });
  stockSalesById.set(sale.id, sale);
  void persistStockSalesToDisk();

  const todayIso = new Date().toISOString().slice(0, 10);
  const cashMethod = cashAmount > 0
    ? paymentMethod as 'efectivo' | 'tarjeta' | 'bizum'
    : 'efectivo';
  addPaymentToDailySummary(
    todayIso,
    cashMethod,
    cashAmount,
    {
      operationType: 'stock_sale',
      concept: `Venta stock: ${updated.productName} (${units} ud.)${clientCardId ? ` · ${clientCardsById.get(clientCardId)?.fullName ?? 'Clienta'}` : ''}${voucherAmount > 0 ? ` · Bono: ${voucherAmount.toFixed(2)} €` : ''}`,
      performedByEmail: session.email,
      paymentType: 'stock',
      clientCardId: clientCardId || undefined,
      clientName: clientCardId ? clientCardsById.get(clientCardId)?.fullName : undefined,
      voucherAmountEuro: voucherAmount,
      totalCoveredAmountEuro: totalAmount,
      voucherPayments: redeemedVoucher
        ? [{ voucherId: redeemedVoucher.voucherId, amountEuro: redeemedVoucher.amountEuro, clientName: clientCardsById.get(clientCardId)?.fullName }]
        : undefined,
      paymentBreakdown: cashAmount > 0
        ? [{ method: cashMethod, amount: cashAmount }]
        : [],
      lineItems: [
        {
          kind: 'stock',
          name: updated.productName,
          quantity: units,
          unitPriceEuro: updated.price,
          amount: totalAmount,
        },
      ],
    },
  );

  return res.status(200).json({
    ok: true,
    product: normalizeStockProduct(updated),
    soldUnits: units,
    totalAmount,
    paymentMethod: cashAmount > 0 ? cashMethod : 'bono',
    cashAmount,
    voucherAmount,
  });
});

app.delete('/api/admin/almacen/:id', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const id = `${req.params['id'] ?? ''}`.trim();

  if (!id) {
    return res.status(400).json({ ok: false, error: 'ID de producto inválido.' });
  }

  const product = stockProductsById.get(id);

  if (!product) {
    return res.status(404).json({ ok: false, error: 'Producto no encontrado.' });
  }

  try {
    await deleteStockProductFromDb(id);
  } catch (error) {
    console.error('Error eliminando producto de stock en DB:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo eliminar el producto en base de datos. Intenta de nuevo.',
    });
  }

  recordStockMovement(product, product.quantity, 0, 'baja_producto', session.email);
  stockProductsById.delete(id);
  void persistStockProductsToDisk();

  return res.status(200).json({ ok: true, id });
});

app.get('/api/admin/cierre-caja', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  let reservations: Awaited<ReturnType<typeof listReservationsForAdmin>> = [];
  try {
    reservations = await listReservationsForAdmin();
  } catch (error) {
    console.warn('No se pudieron cargar reservas para completar el historial de caja:', error);
  }

  const cierres = Array.from(cierreCajaById.values())
    .map((cierre) => hydrateCierreWithReservationDetails(cierre, reservations))
    .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));

  return res.status(200).json({ ok: true, cierres });
});

app.get('/api/admin/cierre-caja/auto-diario', (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  const latestCierreToday = getLatestCierreForDate(todayIso);

  if (latestCierreToday) {
    return res.status(200).json({
      ok: true,
      today: null,
      alreadyClosed: true,
      cierre: latestCierreToday,
    });
  }

  const today = dailyPaymentsByDateIso.get(todayIso) ?? {
    dateIso: todayIso,
    efectivo: 0,
    tarjeta: 0,
    bizum: 0,
    total: 0,
    updatedAtIso: '',
    operationDetails: [],
  };

  return res.status(200).json({
    ok: true,
    today: normalizeDailyPaymentSummary(today),
    alreadyClosed: false,
  });
});

app.post('/api/admin/gastos', (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const concept = `${req.body?.concept ?? ''}`.trim().slice(0, 200);
  const amountRaw = `${req.body?.amountEuro ?? ''}`.trim().replace(',', '.');
  const amountEuro = amountRaw === '' ? NaN : Number(Number(amountRaw).toFixed(2));
  const paymentMethod = `${req.body?.paymentMethod ?? 'efectivo'}`.trim().toLowerCase();
  const paidByEmail = normalizeWorkerEmail(req.body?.paidByEmail) || normalizeWorkerEmail(session.email);

  if (!concept) {
    return res.status(400).json({ ok: false, error: 'Indica el tipo o concepto del gasto.' });
  }

  if (!Number.isFinite(amountEuro) || amountEuro <= 0) {
    return res.status(400).json({ ok: false, error: 'El importe del gasto debe ser mayor que 0.' });
  }

  if (!['efectivo', 'tarjeta', 'bizum'].includes(paymentMethod)) {
    return res.status(400).json({ ok: false, error: 'Selecciona con qué se pagó el gasto.' });
  }

  if (!isAssignableWorkerUser(usersByEmail.get(paidByEmail))) {
    return res.status(400).json({ ok: false, error: 'Selecciona quién hizo el gasto.' });
  }

  const todayIso = new Date().toISOString().slice(0, 10);

  if (getLatestCierreForDate(todayIso)) {
    return res.status(409).json({
      ok: false,
      error: 'El cierre de hoy ya está registrado. Edítalo desde Historial para reflejar este gasto.',
    });
  }

  const paidByUser = usersByEmail.get(paidByEmail);
  const paidByLabel = paidByUser?.username || paidByEmail;
  const registeredBySuffix =
    normalizeWorkerEmail(session.email) !== paidByEmail
      ? ` · Registrado por ${usersByEmail.get(session.email)?.username || session.email}`
      : '';
  const method = paymentMethod as 'efectivo' | 'tarjeta' | 'bizum';

  const summary = addPaymentToDailySummary(todayIso, method, amountEuro, {
    operationType: 'expense',
    concept: `Gasto: ${concept} · ${amountEuro.toFixed(2)} € pagados en ${method} por ${paidByLabel}${registeredBySuffix}`,
    performedByEmail: paidByEmail,
    paymentBreakdown: [{ method, amount: amountEuro }],
    totalCoveredAmountEuro: amountEuro,
  });

  return res.status(200).json({ ok: true, today: summary });
});

app.post('/api/admin/cierre-caja', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  try {
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as {
            efectivo?: unknown;
            tarjeta?: unknown;
            bizum?: unknown;
            notas?: unknown;
          })
        : {};

    const ef = parseCierreAmount(body.efectivo);
    const ta = parseCierreAmount(body.tarjeta);
    const bi = parseCierreAmount(body.bizum);

    if (ef === null || ta === null || bi === null) {
      return res.status(400).json({
        ok: false,
        error: 'Los importes deben ser números válidos.',
      });
    }

    if (ef < 0 || ta < 0 || bi < 0) {
      return res.status(400).json({ ok: false, error: 'Los importes no pueden ser negativos.' });
    }

    const now = new Date();
    const fechaIso = now.toISOString().slice(0, 10);
    const existingCierre = getLatestCierreForDate(fechaIso);

    if (existingCierre) {
      return res.status(409).json({
        ok: false,
        error:
          'Ya existe un cierre registrado para hoy. Revisa el historial para editarlo o anularlo.',
      });
    }

    const dailySummary = dailyPaymentsByDateIso.get(fechaIso);
    const operationDetails = normalizePaymentOperationDetails(dailySummary?.operationDetails ?? []);

    const cierre = normalizeCierre({
      id: buildCierreId(),
      fechaIso,
      efectivo: ef,
      tarjeta: ta,
      bizum: bi,
      total: ef + ta + bi,
      notas: typeof body.notas === 'string' ? body.notas.trim().slice(0, 500) : '',
      registradoPorEmail: session.email,
      createdAtIso: now.toISOString(),
      // preparado para envío futuro a servicio fiscal (ej. Verifactu/SII)
      enviadoAlServicioFiscal: false,
      idServicioFiscal: '',
      operationDetails,
    });

    try {
      await saveCierreCajaToDb(cierre);
    } catch (error) {
      console.error('Error persistiendo cierre de caja en DB:', error);
      return res.status(500).json({
        ok: false,
        error: 'No se pudo guardar el cierre en base de datos. Intenta de nuevo.',
      });
    }

    cierreCajaById.set(cierre.id, cierre);
    void persistCierreCajaToDisk();
    console.log(`[persistencia] cierre guardado en DB id=${cierre.id}`);

    // TODO: cuando se conecte el servicio fiscal externo, llamar aquí a la API
    // correspondiente (ej. Verifactu, SII, software de contabilidad) y actualizar
    // cierre.enviadoAlServicioFiscal y cierre.idServicioFiscal con la respuesta.

    return res.status(200).json({ ok: true, cierre });
  } catch (error) {
    console.error('[cierre-caja] Error registrando cierre:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo registrar el cierre en este momento.',
    });
  }
});

app.patch('/api/admin/cierre-caja/:id', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const id = `${req.params['id'] ?? ''}`.trim();

  if (!id) {
    return res.status(400).json({ ok: false, error: 'ID de cierre inválido.' });
  }

  const existing = cierreCajaById.get(id);

  if (!existing) {
    return res.status(404).json({ ok: false, error: 'Cierre no encontrado.' });
  }

  const body =
    req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? (req.body as { efectivo?: unknown; tarjeta?: unknown; bizum?: unknown; notas?: unknown })
      : {};

  const ef = parseCierreAmount(body.efectivo);
  const ta = parseCierreAmount(body.tarjeta);
  const bi = parseCierreAmount(body.bizum);

  if (ef === null || ta === null || bi === null) {
    return res.status(400).json({ ok: false, error: 'Los importes deben ser números válidos.' });
  }

  if (ef < 0 || ta < 0 || bi < 0) {
    return res.status(400).json({ ok: false, error: 'Los importes no pueden ser negativos.' });
  }

  const updated = normalizeCierre({
    ...existing,
    efectivo: ef,
    tarjeta: ta,
    bizum: bi,
    total: ef + ta + bi,
    notas: typeof body.notas === 'string' ? body.notas.trim().slice(0, 500) : existing.notas,
  });

  try {
    await saveCierreCajaToDb(updated);
  } catch (error) {
    console.error('Error persistiendo actualización de cierre en DB:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo actualizar el cierre en base de datos. Intenta de nuevo.',
    });
  }

  cierreCajaById.set(id, updated);
  void persistCierreCajaToDisk();

  return res.status(200).json({ ok: true, cierre: updated });
});

// Corrige método de pago e importe de una operación ya registrada; ajusta el acumulado del día y el cierre si existe.
app.patch('/api/admin/cierre-caja/operaciones/:operationId', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const operationId = `${req.params['operationId'] ?? ''}`.trim();
  const dateIso = `${req.body?.dateIso ?? ''}`.trim();
  const paymentMethod = `${req.body?.paymentMethod ?? ''}`.trim().toLowerCase();
  const amountRaw = `${req.body?.amountEuro ?? ''}`.trim().replace(',', '.');
  const amountEuro = amountRaw === '' ? NaN : Number(Number(amountRaw).toFixed(2));

  if (!operationId || !/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) {
    return res.status(400).json({ ok: false, error: 'Operación o fecha inválida.' });
  }

  if (!['efectivo', 'tarjeta', 'bizum'].includes(paymentMethod)) {
    return res.status(400).json({ ok: false, error: 'Selecciona efectivo, tarjeta o bizum.' });
  }

  if (!Number.isFinite(amountEuro) || amountEuro < 0) {
    return res.status(400).json({ ok: false, error: 'El importe debe ser un número igual o mayor que 0.' });
  }

  const method = paymentMethod as 'efectivo' | 'tarjeta' | 'bizum';
  const dailySummary = dailyPaymentsByDateIso.get(dateIso);
  const cierresForDate = Array.from(cierreCajaById.values()).filter(
    (cierre) => cierre.fechaIso === dateIso,
  );
  const sourceDetail =
    dailySummary?.operationDetails.find((detail) => detail.id === operationId) ??
    cierresForDate
      .flatMap((cierre) => cierre.operationDetails)
      .find((detail) => detail.id === operationId);

  if (!sourceDetail) {
    return res.status(404).json({ ok: false, error: 'Operación no encontrada en ese día.' });
  }

  if (sourceDetail.operationType === 'gift_voucher_refund') {
    return res.status(400).json({ ok: false, error: 'Los reintegros de bono no se pueden editar.' });
  }

  const sign = sourceDetail.operationType === 'expense' ? -1 : 1;
  const previousAllocations = sourceDetail.paymentBreakdown?.length
    ? sourceDetail.paymentBreakdown
    : sourceDetail.amount > 0
      ? [{ method: sourceDetail.paymentMethod, amount: sourceDetail.amount }]
      : [];
  const nextAllocations = amountEuro > 0 ? [{ method, amount: amountEuro }] : [];

  const applyDelta = (totals: { efectivo: number; tarjeta: number; bizum: number }) => {
    const next = { ...totals };
    previousAllocations.forEach((entry) => {
      next[entry.method] = Number((next[entry.method] - sign * entry.amount).toFixed(2));
    });
    nextAllocations.forEach((entry) => {
      next[entry.method] = Number((next[entry.method] + sign * entry.amount).toFixed(2));
    });
    return next;
  };

  const editedByLabel = usersByEmail.get(session.email)?.username || session.email;
  const previousLabel = previousAllocations
    .map((entry) => `${entry.method} ${entry.amount.toFixed(2)} €`)
    .join(' + ') || 'sin importe';
  const patchDetail = (detail: PaymentOperationDetail): PaymentOperationDetail =>
    detail.id !== operationId
      ? detail
      : normalizePaymentOperationDetail({
          ...detail,
          amount: amountEuro,
          paymentMethod: method,
          paymentBreakdown: nextAllocations,
          totalCoveredAmountEuro: Number(
            (amountEuro + Math.max(0, Number(detail.voucherAmountEuro ?? 0))).toFixed(2),
          ),
          concept: `${detail.concept} · Corregido por ${editedByLabel}: antes ${previousLabel}`,
        });

  let updatedSummary: DailyPaymentSummaryItem | null = null;
  if (dailySummary && dailySummary.operationDetails.some((detail) => detail.id === operationId)) {
    updatedSummary = normalizeDailyPaymentSummary({
      ...dailySummary,
      ...applyDelta(dailySummary),
      updatedAtIso: new Date().toISOString(),
      operationDetails: dailySummary.operationDetails.map(patchDetail),
    });
    dailyPaymentsByDateIso.set(dateIso, updatedSummary);
    void persistDailyPaymentsToDisk();
    try {
      await saveDailyPaymentToDb(updatedSummary);
    } catch (error) {
      console.error('Error persistiendo corrección de operación en acumulado diario:', error);
      return res.status(500).json({ ok: false, error: 'No se pudo guardar la corrección.' });
    }
  }

  const updatedCierres: CierreCajaItem[] = [];
  for (const cierre of cierresForDate) {
    if (!cierre.operationDetails.some((detail) => detail.id === operationId)) {
      continue;
    }
    const totals = applyDelta(cierre);
    const updatedCierre = normalizeCierre({
      ...cierre,
      ...totals,
      total: Number((totals.efectivo + totals.tarjeta + totals.bizum).toFixed(2)),
      operationDetails: cierre.operationDetails.map(patchDetail),
    });
    try {
      await saveCierreCajaToDb(updatedCierre);
    } catch (error) {
      console.error('Error persistiendo corrección de operación en cierre:', error);
      return res.status(500).json({ ok: false, error: 'No se pudo guardar la corrección en el cierre.' });
    }
    cierreCajaById.set(updatedCierre.id, updatedCierre);
    updatedCierres.push(updatedCierre);
  }
  if (updatedCierres.length > 0) {
    void persistCierreCajaToDisk();
  }

  return res.status(200).json({ ok: true, today: updatedSummary, cierres: updatedCierres });
});

app.delete('/api/admin/cierre-caja/:id', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const id = `${req.params['id'] ?? ''}`.trim();

  if (!id) {
    return res.status(400).json({ ok: false, error: 'ID de cierre inválido.' });
  }

  if (!cierreCajaById.has(id)) {
    return res.status(404).json({ ok: false, error: 'Cierre no encontrado.' });
  }

  try {
    await deleteCierreCajaFromDb(id);
  } catch (error) {
    console.error('Error eliminando cierre de caja en DB:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo eliminar el cierre en base de datos. Intenta de nuevo.',
    });
  }

  cierreCajaById.delete(id);
  void persistCierreCajaToDisk();

  return res.status(200).json({ ok: true });
});

app.get('/api/admin/clientes', (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const cards = Array.from(clientCardsById.values())
    .map((card) => serializeClientCardForResponse(card))
    .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));

  return res.status(200).json({ ok: true, cards });
});

app.post('/api/admin/clientes', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const fullName = `${req.body?.fullName ?? ''}`.trim();
  const email = `${req.body?.email ?? ''}`.trim().toLowerCase();
  const phone = `${req.body?.phone ?? ''}`.trim();
  const birthDateRaw = `${req.body?.birthDateIso ?? ''}`.trim();
  const birthDateIso = normalizeBirthDateIso(req.body?.birthDateIso);
  const notes = `${req.body?.notes ?? ''}`.trim().slice(0, 500);
  const hasAviso = Boolean(req.body?.hasAviso);

  if (isFutureBirthDateIso(birthDateRaw)) {
    return res.status(400).json({
      ok: false,
      error: 'La fecha de nacimiento no puede ser posterior a hoy.',
    });
  }

  if (!fullName || !email || !phone) {
    return res.status(400).json({
      ok: false,
      error: 'Nombre, email y teléfono son obligatorios.',
    });
  }

  const isValidEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);

  if (!isValidEmail) {
    return res.status(400).json({ ok: false, error: 'El email no tiene un formato válido.' });
  }

  const existingWithEmail = Array.from(clientCardsById.values()).find(
    (card) => card.email === email,
  );

  if (existingWithEmail) {
    return res.status(409).json({ ok: false, error: 'Ya existe una ficha con ese email.' });
  }

  const card: ClientCardItem = {
    id: buildClientCardId(),
    fullName,
    email,
    phone,
    birthDateIso,
    notes,
    hasAviso,
    createdAtIso: new Date().toISOString(),
    createdByEmail: session.email,
    treatments: [],
  };

  const normalizedCard = normalizeClientCard(card);

  try {
    await saveClientCardToDb(normalizedCard);
  } catch (error) {
    console.error('Error persistiendo ficha de cliente en DB:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo guardar la ficha en base de datos. Intenta de nuevo.',
    });
  }

  clientCardsById.set(card.id, normalizedCard);
  void persistClientCardsToDisk();
  console.log(`[persistencia] ficha guardada en DB id=${normalizedCard.id}`);

  return res.status(200).json({ ok: true, card: serializeClientCardForResponse(normalizedCard) });
});

app.patch('/api/admin/clientes/:id', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const id = `${req.params['id'] ?? ''}`.trim();
  const fullName = `${req.body?.fullName ?? ''}`.trim();
  const email = `${req.body?.email ?? ''}`.trim().toLowerCase();
  const phone = `${req.body?.phone ?? ''}`.trim();
  const birthDateRaw = `${req.body?.birthDateIso ?? ''}`.trim();
  const birthDateIso = normalizeBirthDateIso(req.body?.birthDateIso);
  const notes = `${req.body?.notes ?? ''}`.trim().slice(0, 500);
  const hasAviso = Boolean(req.body?.hasAviso);

  if (isFutureBirthDateIso(birthDateRaw)) {
    return res.status(400).json({
      ok: false,
      error: 'La fecha de nacimiento no puede ser posterior a hoy.',
    });
  }

  if (!id || !fullName || !email || !phone) {
    return res.status(400).json({
      ok: false,
      error: 'Nombre, email y teléfono son obligatorios.',
    });
  }

  const card = clientCardsById.get(id);

  if (!card) {
    return res.status(404).json({ ok: false, error: 'Ficha de cliente no encontrada.' });
  }

  const isValidEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);

  if (!isValidEmail) {
    return res.status(400).json({ ok: false, error: 'El email no tiene un formato válido.' });
  }

  const existingWithEmail = Array.from(clientCardsById.values()).find(
    (currentCard) => currentCard.email === email && currentCard.id !== id,
  );

  if (existingWithEmail) {
    return res.status(409).json({ ok: false, error: 'Ya existe una ficha con ese email.' });
  }

  const nextCard = normalizeClientCard({
    ...card,
    fullName,
    email,
    phone,
    birthDateIso,
    notes,
    hasAviso,
  });

  try {
    await saveClientCardToDb(nextCard);
  } catch (error) {
    console.error('Error persistiendo actualización de ficha de cliente en DB:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo actualizar la ficha en base de datos. Intenta de nuevo.',
    });
  }

  clientCardsById.set(id, nextCard);
  void persistClientCardsToDisk();

  return res.status(200).json({ ok: true, card: serializeClientCardForResponse(nextCard) });
});

app.delete('/api/admin/clientes/:id', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const id = `${req.params['id'] ?? ''}`.trim();

  if (!id) {
    return res.status(400).json({ ok: false, error: 'ID de clienta inválido.' });
  }

  const card = clientCardsById.get(id);

  if (!card) {
    return res.status(404).json({ ok: false, error: 'Ficha de clienta no encontrada.' });
  }

  const normalizePhone = (value: string): string => `${value}`.replace(/\D/g, '');
  const cardEmail = `${card.email ?? ''}`.trim().toLowerCase();
  const cardPhone = normalizePhone(card.phone ?? '');

  let deletedReservations = 0;

  try {
    const reservations = await listReservationsForAdmin();
    const linkedReservations = reservations.filter((reservation) => {
      const reservationEmail = `${reservation.customerEmail ?? ''}`.trim().toLowerCase();
      const reservationPhone = normalizePhone(reservation.customerPhone ?? '');

      if (cardEmail && reservationEmail && reservationEmail === cardEmail) {
        return true;
      }

      if (cardPhone && reservationPhone && reservationPhone === cardPhone) {
        return true;
      }

      return false;
    });

    for (const reservation of linkedReservations) {
      await deleteReservationById(reservation.id);
      await notifyFreedAvailability({
        dateIso: reservation.dateIso,
        startTime: reservation.startTime,
        endTime: reservation.endTime,
        appointmentTypeName: reservation.appointmentTypeName,
      });
      deletedReservations += 1;
    }

    await deleteClientCardFromDb(id);
  } catch (error) {
    console.error('Error eliminando clienta y reservas asociadas:', error);
    return res.status(500).json({
      ok: false,
      error:
        'No se pudo eliminar la clienta y sus reservas asociadas en base de datos. Intenta de nuevo.',
    });
  }

  clientCardsById.delete(id);
  void persistClientCardsToDisk();

  return res.status(200).json({ ok: true, deletedReservations });
});

app.post('/api/admin/clientes/:id/packs', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const id = `${req.params['id'] ?? ''}`.trim();
  const name = `${req.body?.name ?? ''}`.trim();
  const note = `${req.body?.note ?? ''}`.trim().slice(0, 300);

  if (!id || !name) {
    return res
      .status(400)
      .json({ ok: false, error: 'ID de cliente y tratamiento son obligatorios.' });
  }

  const card = clientCardsById.get(id);

  if (!card) {
    return res.status(404).json({ ok: false, error: 'Ficha de cliente no encontrada.' });
  }

  const treatment: ClientTreatmentItem = {
    id: buildClientTreatmentId(),
    name: name.slice(0, 80),
    note,
    createdAtIso: new Date().toISOString(),
    createdByEmail: session.email,
    priceEuro: getPackPriceByName(name.slice(0, 80)),
    paymentMethod: null,
  };

  const nextCard = normalizeClientCard({
    ...card,
    treatments: [treatment, ...(card.treatments ?? [])],
  });

  try {
    await saveClientCardToDb(nextCard);
  } catch (error) {
    console.error('Error persistiendo tratamiento en DB:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo guardar el tratamiento en base de datos. Intenta de nuevo.',
    });
  }

  clientCardsById.set(card.id, nextCard);
  void persistClientCardsToDisk();

  return res.status(200).json({ ok: true, card: serializeClientCardForResponse(nextCard) });
});

app.post('/api/admin/clientes/:id/comentarios', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const id = `${req.params['id'] ?? ''}`.trim();
  const text = `${req.body?.text ?? ''}`.trim().slice(0, 500);
  const dateIso = `${req.body?.dateIso ?? ''}`.trim().slice(0, 10);
  const startTime = `${req.body?.startTime ?? ''}`.trim().slice(0, 5);
  const appointmentTypeName = `${req.body?.appointmentTypeName ?? ''}`.trim().slice(0, 160);
  const reservationId = `${req.body?.reservationId ?? ''}`.trim().slice(0, 80);

  if (!id || !text) {
    return res.status(400).json({ ok: false, error: 'El comentario no puede estar vacío.' });
  }

  const card = clientCardsById.get(id);

  if (!card) {
    return res.status(404).json({ ok: false, error: 'Ficha de cliente no encontrada.' });
  }

  const note: ClientAppointmentNoteItem = {
    id: buildClientAppointmentNoteId(),
    text,
    dateIso,
    startTime,
    appointmentTypeName,
    reservationId,
    createdAtIso: new Date().toISOString(),
    createdByEmail: session.email,
  };

  const nextCard = normalizeClientCard({
    ...card,
    appointmentNotes: [note, ...(card.appointmentNotes ?? [])],
  });

  try {
    await saveClientCardToDb(nextCard);
  } catch (error) {
    console.error('Error persistiendo comentario de cita en DB:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo guardar el comentario en la ficha. Intenta de nuevo.',
    });
  }

  clientCardsById.set(card.id, nextCard);
  void persistClientCardsToDisk();

  return res.status(200).json({ ok: true, card: serializeClientCardForResponse(nextCard) });
});

app.patch('/api/admin/clientes/:clientId/packs/:treatmentId/payment', async (req, res) => {
  seedAuthUsers();
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const clientId = `${req.params['clientId'] ?? ''}`.trim();
  const treatmentId = `${req.params['treatmentId'] ?? ''}`.trim();
  const priceEuro = Number(req.body?.priceEuro ?? NaN);
  const paymentMethod = req.body?.paymentMethod ?? null;
  const giftVoucherPaymentRaw =
    req.body?.giftVoucherPayment && typeof req.body.giftVoucherPayment === 'object'
      ? (req.body.giftVoucherPayment as { voucherId?: unknown; amountEuro?: unknown })
      : null;
  const giftVoucherId = `${giftVoucherPaymentRaw?.voucherId ?? ''}`.trim();
  const giftVoucherAmount = Number(giftVoucherPaymentRaw?.amountEuro ?? 0);
  const cashAmount = Number(Math.max(0, priceEuro - giftVoucherAmount).toFixed(2));

  if (!clientId || !treatmentId) {
    return res.status(400).json({
      ok: false,
      error: 'ID de cliente e ID de tratamiento son obligatorios.',
    });
  }

  if (!Number.isFinite(giftVoucherAmount) || giftVoucherAmount < 0 || (giftVoucherAmount > 0 && !giftVoucherId)) {
    return res.status(400).json({ ok: false, error: 'Importe de bono inválido.' });
  }

  if (cashAmount > 0 && !['efectivo', 'tarjeta', 'bizum'].includes(paymentMethod)) {
    return res.status(400).json({
      ok: false,
      error: 'Selecciona el método para el importe restante.',
    });
  }

  if (giftVoucherAmount > priceEuro + 0.001) {
    return res.status(400).json({ ok: false, error: 'El bono no puede superar el importe del tratamiento.' });
  }

  if (!Number.isFinite(priceEuro) || priceEuro < 0) {
    return res.status(400).json({
      ok: false,
      error: 'Precio debe ser un número válido igual o mayor que 0.',
    });
  }

  const card = clientCardsById.get(clientId);

  if (!card) {
    return res.status(404).json({ ok: false, error: 'Ficha de cliente no encontrada.' });
  }

  const treatment = card.treatments?.find((t) => t.id === treatmentId);

  if (!treatment) {
    return res.status(404).json({ ok: false, error: 'Tratamiento no encontrado.' });
  }

  if (treatment.paymentMethod) {
    return res.status(409).json({
      ok: false,
      error: `Este tratamiento ya estaba cobrado por ${treatment.paymentMethod}.`,
    });
  }

  let redeemedVoucher: { voucherId: string; amountEuro: number } | null = null;
  if (giftVoucherAmount > 0) {
    const redemption = await redeemClientGiftVoucher(
      clientId,
      giftVoucherId,
      giftVoucherAmount,
      `Tratamiento ${treatment.name}`,
      session.email,
    );
    if (!redemption.ok) {
      const error = redemption.reason === 'insufficient'
        ? `Saldo insuficiente en el bono: ${(redemption.balanceEuro ?? 0).toFixed(2)} €.`
        : 'El bono seleccionado no está disponible en esta ficha.';
      return res.status(409).json({ ok: false, error });
    }
    redeemedVoucher = { voucherId: giftVoucherId, amountEuro: giftVoucherAmount };
  }

  const updatedTreatment: ClientTreatmentItem = {
    ...treatment,
    priceEuro: Number(priceEuro.toFixed(2)),
    paymentMethod: cashAmount > 0
      ? paymentMethod as 'efectivo' | 'tarjeta' | 'bizum'
      : 'bono',
  };

  const updatedTreatments = (card.treatments ?? []).map((t) =>
    t.id === treatmentId ? updatedTreatment : t,
  );

  const updatedCard: ClientCardItem = {
    ...(clientCardsById.get(clientId) ?? card),
    treatments: updatedTreatments,
  };

  try {
    await saveClientCardToDb(updatedCard);
  } catch (error) {
    if (redeemedVoucher) {
      await refundClientGiftVoucherRedemption(
        clientId,
        redeemedVoucher.voucherId,
        redeemedVoucher.amountEuro,
        `Tratamiento ${treatment.name}`,
        session.email,
      ).catch((refundError: unknown) => {
        console.error('No se pudo reintegrar el bono tras fallar el pago de tratamiento:', refundError);
      });
    }
    console.error('Error persistiendo pago de tratamiento en DB:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo guardar el cobro en base de datos. Intenta de nuevo.',
    });
  }

  clientCardsById.set(clientId, updatedCard);
  void persistClientCardsToDisk();
  const todayIso = new Date().toISOString().slice(0, 10);
  addPaymentToDailySummary(
    todayIso,
    cashAmount > 0 ? paymentMethod as 'efectivo' | 'tarjeta' | 'bizum' : 'efectivo',
    cashAmount,
    {
      operationType: 'client_pack_payment',
      concept: `Pack: ${updatedTreatment.name}`,
      performedByEmail: session.email,
      paymentType: 'client_treatment',
      clientCardId: clientId,
      clientName: updatedCard.fullName,
      voucherAmountEuro: giftVoucherAmount,
      totalCoveredAmountEuro: Number(priceEuro.toFixed(2)),
      voucherPayments: redeemedVoucher
        ? [{ voucherId: redeemedVoucher.voucherId, amountEuro: redeemedVoucher.amountEuro, clientName: updatedCard.fullName }]
        : undefined,
      paymentBreakdown: cashAmount > 0 && paymentMethod
        ? [{ method: paymentMethod as 'efectivo' | 'tarjeta' | 'bizum', amount: cashAmount }]
        : [],
      lineItems: [
        {
          kind: 'service',
          name: updatedTreatment.name,
          quantity: 1,
          unitPriceEuro: Number(priceEuro.toFixed(2)),
          amount: Number(priceEuro.toFixed(2)),
        },
      ],
    },
  );

  return res.status(200).json({ ok: true, card: serializeClientCardForResponse(updatedCard) });
});

app.post('/api/admin/clientes/:id/bonos', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);
  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const clientId = `${req.params['id'] ?? ''}`.trim();
  const amountRaw = Number(`${req.body?.amountEuro ?? ''}`.replace(',', '.'));
  const paymentMethod = `${req.body?.paymentMethod ?? ''}`.trim();
  const giftedByName = `${req.body?.giftedByName ?? ''}`.trim().slice(0, 100);
  const note = `${req.body?.note ?? ''}`.trim().slice(0, 300);

  if (!clientId || !clientCardsById.has(clientId)) {
    return res.status(404).json({ ok: false, error: 'Ficha de clienta no encontrada.' });
  }
  if (!Number.isFinite(amountRaw) || amountRaw <= 0 || amountRaw > 10000) {
    return res.status(400).json({ ok: false, error: 'El importe del bono debe ser mayor que 0.' });
  }
  if (!['efectivo', 'tarjeta', 'bizum'].includes(paymentMethod)) {
    return res.status(400).json({ ok: false, error: 'Selecciona el método de pago del bono.' });
  }

  const amountEuro = Number(amountRaw.toFixed(2));
  const now = new Date().toISOString();
  const voucher: ClientGiftVoucherItem = {
    id: `bono-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    initialAmountEuro: amountEuro,
    balanceEuro: amountEuro,
    issuedAtIso: now,
    issuedByEmail: session.email,
    paymentMethod: paymentMethod as 'efectivo' | 'tarjeta' | 'bizum',
    giftedByName: giftedByName || undefined,
    note: note || undefined,
    ledger: [
      {
        id: `mov-bono-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        type: 'issued',
        amountEuro,
        createdAtIso: now,
        createdByEmail: session.email,
        concept: giftedByName ? `Bono regalo emitido por ${giftedByName}` : 'Bono regalo emitido',
        paymentMethod: paymentMethod as 'efectivo' | 'tarjeta' | 'bizum',
      },
    ],
  };

  try {
    const { card } = await mutateClientGiftVouchers(clientId, (vouchers) => ({
      vouchers: [voucher, ...vouchers],
      result: voucher,
    }));

    addPaymentToDailySummary(
      new Date().toISOString().slice(0, 10),
      paymentMethod as 'efectivo' | 'tarjeta' | 'bizum',
      amountEuro,
      {
        operationType: 'gift_voucher_sale',
        concept: `Bono regalo ${amountEuro.toFixed(2)} €${giftedByName ? ` · De: ${giftedByName}` : ''}`,
        performedByEmail: session.email,
        clientCardId: clientId,
        clientName: card.fullName,
        lineItems: [
          {
            kind: 'service',
            name: 'Bono regalo',
            quantity: 1,
            unitPriceEuro: amountEuro,
            amount: amountEuro,
          },
        ],
      },
    );

    return res.status(200).json({
      ok: true,
      card: serializeClientCardForResponse(card),
      voucher,
    });
  } catch (error) {
    console.error('Error emitiendo bono regalo:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo emitir el bono regalo.' });
  }
});

app.post('/api/admin/clientes/:id/bonos/:voucherId/canjear', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);
  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const clientId = `${req.params['id'] ?? ''}`.trim();
  const voucherId = `${req.params['voucherId'] ?? ''}`.trim();
  const amountEuro = Number(`${req.body?.amountEuro ?? ''}`.replace(',', '.'));
  const concept = `${req.body?.concept ?? ''}`.trim().slice(0, 180);
  const reservationId = `${req.body?.reservationId ?? ''}`.trim() || undefined;

  if (!clientId || !voucherId || !Number.isFinite(amountEuro) || amountEuro <= 0 || !concept) {
    return res.status(400).json({ ok: false, error: 'Datos de canje de bono inválidos.' });
  }

  try {
    const { card, result } = await mutateClientGiftVouchers<
      | { ok: true; voucher: ClientGiftVoucherItem }
      | { ok: false; reason: 'not-found' }
      | { ok: false; reason: 'insufficient'; balanceEuro: number }
    >(clientId, (vouchers) => {
      const index = vouchers.findIndex((item) => item.id === voucherId);
      if (index < 0) {
        return { vouchers, result: { ok: false as const, reason: 'not-found' as const } };
      }

      const voucher = vouchers[index];
      const safeAmount = Number(amountEuro.toFixed(2));
      if (safeAmount > voucher.balanceEuro + 0.001) {
        return {
          vouchers,
          result: { ok: false as const, reason: 'insufficient' as const, balanceEuro: voucher.balanceEuro },
        };
      }

      const entry: ClientGiftVoucherLedgerEntry = {
        id: `mov-bono-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        type: 'redeemed',
        amountEuro: safeAmount,
        createdAtIso: new Date().toISOString(),
        createdByEmail: session.email,
        concept,
        reservationId,
      };
      const updatedVoucher = {
        ...voucher,
        balanceEuro: Number(Math.max(0, voucher.balanceEuro - safeAmount).toFixed(2)),
        ledger: [entry, ...voucher.ledger],
      };
      const nextVouchers = [...vouchers];
      nextVouchers[index] = updatedVoucher;
      return { vouchers: nextVouchers, result: { ok: true as const, voucher: updatedVoucher } };
    });

    if (!result.ok) {
      if (result.reason === 'not-found') {
        return res.status(404).json({ ok: false, error: 'Bono regalo no encontrado.' });
      }
      return res.status(409).json({
        ok: false,
        error: `Saldo insuficiente. Disponible: ${result.balanceEuro.toFixed(2)} €.`,
      });
    }

    return res.status(200).json({
      ok: true,
      card: serializeClientCardForResponse(card),
      voucher: result.voucher,
    });
  } catch (error) {
    console.error('Error canjeando bono regalo:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo descontar el bono regalo.' });
  }
});

app.get('/api/admin/empleados', (req, res) => {
  seedAuthUsers();
  const session = getAuthSession(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  if (session.role !== 'superadmin') {
    const users = listUsersForSuperadmin().filter(
      (user) => user.role === 'admin' || user.role === 'superadmin',
    );
    return res.status(200).json({ ok: true, users });
  }

  return res.status(200).json({
    ok: true,
    users: listUsersForSuperadmin(),
  });
});

app.post('/api/admin/empleados', (req, res) => {
  seedAuthUsers();
  const session = isSuperadminRequest(req.headers.cookie);

  if (!session.isSuperadmin) {
    return res.status(403).json({ ok: false, error: 'Solo superadmin puede gestionar empleados.' });
  }

  const email = `${req.body?.email ?? ''}`.trim().toLowerCase();
  const username = `${req.body?.username ?? ''}`.trim();
  const password = `${req.body?.password ?? ''}`;
  const role = `${req.body?.role ?? 'admin'}`.trim() as AppUserRole;
  const usernameLower = username.toLowerCase();
  const rawPermissions: unknown = req.body?.permissions;
  const permissions: EmployeePermission[] = Array.isArray(rawPermissions)
    ? rawPermissions.filter((p): p is EmployeePermission =>
        ALL_EMPLOYEE_PERMISSIONS.includes(p as EmployeePermission),
      )
    : [];

  if (!email || !username || !password) {
    return res
      .status(400)
      .json({ ok: false, error: 'Email, usuario y contraseña son obligatorios.' });
  }

  const isValidEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);

  if (!isValidEmail) {
    return res.status(400).json({ ok: false, error: 'El email no tiene un formato válido.' });
  }

  if (username.length < 3 || username.length > 40) {
    return res
      .status(400)
      .json({ ok: false, error: 'El usuario debe tener entre 3 y 40 caracteres.' });
  }

  if (password.length < 8) {
    return res
      .status(400)
      .json({ ok: false, error: 'La contraseña debe tener al menos 8 caracteres.' });
  }

  if (!/[A-Z]/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
    return res.status(400).json({
      ok: false,
      error: 'La contraseña debe incluir una mayúscula y un carácter especial.',
    });
  }

  if (!['admin', 'client'].includes(role)) {
    return res.status(400).json({ ok: false, error: 'Rol inválido.' });
  }

  if (email === adminOwnerEmail) {
    return res.status(409).json({ ok: false, error: 'Ese email está reservado para superadmin.' });
  }

  if (usersByEmail.has(email)) {
    return res.status(409).json({ ok: false, error: 'Ya existe una cuenta con ese email.' });
  }

  if (usersByUsername.has(usernameLower)) {
    return res.status(409).json({ ok: false, error: 'Ese nombre de usuario ya está en uso.' });
  }

  upsertUser({
    id: buildUserId(),
    email,
    username,
    usernameLower,
    passwordHash: hashPassword(password),
    role,
    createdAtIso: new Date().toISOString(),
    tracking: createDefaultTrackingInfo(),
    permissions,
  });

  return res.status(200).json({ ok: true });
});

app.patch('/api/admin/superadmin/credenciales', (req, res) => {
  seedAuthUsers();
  const session = isSuperadminRequest(req.headers.cookie);

  if (!session.isSuperadmin) {
    return res
      .status(403)
      .json({ ok: false, error: 'Solo superadmin puede actualizar credenciales.' });
  }

  const currentSuperadmin = getSuperadminUser();

  if (!currentSuperadmin) {
    return res.status(404).json({ ok: false, error: 'No se encontró la cuenta superadmin.' });
  }

  const email = `${req.body?.email ?? ''}`.trim().toLowerCase();
  const username = `${req.body?.username ?? ''}`.trim();
  const password = `${req.body?.password ?? ''}`;
  const usernameLower = username.toLowerCase();

  if (!email || !username) {
    return res.status(400).json({ ok: false, error: 'Email y usuario son obligatorios.' });
  }

  const isValidEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);

  if (!isValidEmail) {
    return res.status(400).json({ ok: false, error: 'El email no tiene un formato válido.' });
  }

  if (username.length < 3 || username.length > 40) {
    return res
      .status(400)
      .json({ ok: false, error: 'El usuario debe tener entre 3 y 40 caracteres.' });
  }

  if (password) {
    if (password.length < 8) {
      return res
        .status(400)
        .json({ ok: false, error: 'La contraseña debe tener al menos 8 caracteres.' });
    }

    if (!/[A-Z]/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
      return res.status(400).json({
        ok: false,
        error: 'La contraseña debe incluir una mayúscula y un carácter especial.',
      });
    }
  }

  const userByEmail = usersByEmail.get(email);

  if (userByEmail && userByEmail.id !== currentSuperadmin.id) {
    return res.status(409).json({ ok: false, error: 'Ya existe una cuenta con ese email.' });
  }

  const userByUsername = usersByUsername.get(usernameLower);

  if (userByUsername && userByUsername.id !== currentSuperadmin.id) {
    return res.status(409).json({ ok: false, error: 'Ese nombre de usuario ya está en uso.' });
  }

  usersByEmail.delete(currentSuperadmin.email);
  usersByUsername.delete(currentSuperadmin.usernameLower);

  const updatedSuperadmin: AppUser = {
    ...currentSuperadmin,
    email,
    username,
    usernameLower,
    passwordHash: password ? hashPassword(password) : currentSuperadmin.passwordHash,
    role: 'superadmin',
  };

  upsertUser(updatedSuperadmin);
  adminOwnerEmail = updatedSuperadmin.email;

  const maxAgeSeconds = 60 * 60 * 24 * 7;
  const expiresAt = Date.now() + maxAgeSeconds * 1000;
  const token = createAuthSessionToken(updatedSuperadmin, expiresAt);

  res.setHeader('Set-Cookie', buildAuthCookieValue(token, maxAgeSeconds));

  return res.status(200).json({
    ok: true,
    user: {
      email: updatedSuperadmin.email,
      username: updatedSuperadmin.username,
      role: updatedSuperadmin.role,
    },
  });
});

app.delete('/api/admin/empleados/:email', (req, res) => {
  seedAuthUsers();
  const session = isSuperadminRequest(req.headers.cookie);

  if (!session.isSuperadmin) {
    return res.status(403).json({ ok: false, error: 'Solo superadmin puede gestionar empleados.' });
  }

  const email = `${req.params['email'] ?? ''}`.trim().toLowerCase();

  if (!email) {
    return res.status(400).json({ ok: false, error: 'Email inválido.' });
  }

  const targetUser = usersByEmail.get(email);

  if (!targetUser) {
    return res.status(404).json({ ok: false, error: 'Usuario no encontrado.' });
  }

  if (targetUser.email === adminOwnerEmail || targetUser.role === 'superadmin') {
    return res.status(409).json({ ok: false, error: 'La cuenta superadmin no se puede eliminar.' });
  }

  usersByEmail.delete(targetUser.email);
  usersByUsername.delete(targetUser.usernameLower);
  void persistUsersToDisk();
  deleteUserFromDb(targetUser.email).catch((err: unknown) => {
    console.error('Error eliminando usuario de DB:', err);
  });

  return res.status(200).json({ ok: true });
});

app.patch('/api/admin/empleados/:email/rol', (req, res) => {
  seedAuthUsers();
  const session = isSuperadminRequest(req.headers.cookie);

  if (!session.isSuperadmin) {
    return res.status(403).json({ ok: false, error: 'Solo superadmin puede gestionar empleados.' });
  }

  const email = `${req.params['email'] ?? ''}`.trim().toLowerCase();
  const role = `${req.body?.role ?? ''}`.trim() as AppUserRole;

  if (!email || !['admin', 'client'].includes(role)) {
    return res.status(400).json({ ok: false, error: 'Parámetros inválidos.' });
  }

  const targetUser = usersByEmail.get(email);

  if (!targetUser) {
    return res.status(404).json({ ok: false, error: 'Usuario no encontrado.' });
  }

  if (targetUser.email === adminOwnerEmail) {
    return res
      .status(409)
      .json({ ok: false, error: 'La cuenta superadmin no se puede modificar.' });
  }

  upsertUser({
    ...targetUser,
    role,
    permissions: role === 'client' ? [] : (targetUser.permissions ?? []),
  });

  return res.status(200).json({ ok: true });
});

app.patch('/api/admin/empleados/:email/permissions', (req, res) => {
  seedAuthUsers();
  const session = isSuperadminRequest(req.headers.cookie);

  if (!session.isSuperadmin) {
    return res.status(403).json({ ok: false, error: 'Solo superadmin puede gestionar empleados.' });
  }

  const email = `${req.params['email'] ?? ''}`.trim().toLowerCase();
  const rawPermissions: unknown = req.body?.permissions;

  if (!email) {
    return res.status(400).json({ ok: false, error: 'Email inválido.' });
  }

  const targetUser = usersByEmail.get(email);

  if (!targetUser) {
    return res.status(404).json({ ok: false, error: 'Usuario no encontrado.' });
  }

  if (targetUser.role === 'superadmin') {
    return res
      .status(409)
      .json({ ok: false, error: 'El superadmin siempre tiene todos los permisos.' });
  }

  const permissions: EmployeePermission[] = Array.isArray(rawPermissions)
    ? rawPermissions.filter((p): p is EmployeePermission =>
        ALL_EMPLOYEE_PERMISSIONS.includes(p as EmployeePermission),
      )
    : [];

  upsertUser({ ...targetUser, permissions });

  return res.status(200).json({ ok: true, permissions });
});

app.patch('/api/admin/empleados/:email/tracking', (req, res) => {
  seedAuthUsers();
  const session = isSuperadminRequest(req.headers.cookie);

  if (!session.isSuperadmin) {
    return res.status(403).json({ ok: false, error: 'Solo superadmin puede gestionar empleados.' });
  }

  const email = `${req.params['email'] ?? ''}`.trim().toLowerCase();
  const action = `${req.body?.action ?? ''}`.trim() as EmployeeTrackingAction;
  const note = `${req.body?.note ?? ''}`.trim().slice(0, 160);
  const nowIso = new Date().toISOString();
  const targetUser = usersByEmail.get(email);

  if (!targetUser) {
    return res.status(404).json({ ok: false, error: 'Usuario no encontrado.' });
  }

  if (targetUser.role === 'superadmin') {
    return res.status(409).json({ ok: false, error: 'La cuenta superadmin no admite fichaje.' });
  }

  const currentTracking = normalizeTrackingInfo(targetUser.tracking);
  const nextTracking = resolveNextTrackingState(currentTracking, action, note, nowIso);

  if (!nextTracking) {
    return res.status(400).json({ ok: false, error: 'Acción de fichaje inválida.' });
  }

  upsertUser({
    ...targetUser,
    tracking: nextTracking,
  });

  return res.status(200).json({ ok: true });
});

app.get('/api/admin/reservas', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  try {
    const reservations = await listReservationsForAdmin();
    await dispatch48hReservationReminders(reservations);
    await dispatch48hSignalPaymentReminders(reservations);
    return res.status(200).json({ ok: true, reservations });
  } catch (error) {
    console.error('Error listando reservas admin:', error);
    return res.status(500).json({ ok: false, error: 'No se pudieron listar las reservas.' });
  }
});

app.patch('/api/admin/reservas/:id/client-confirmation', async (req, res) => {
  const session = isSuperadminRequest(req.headers.cookie);

  if (!session.isSuperadmin) {
    return res.status(403).json({ ok: false, error: 'Solo superadmin puede confirmar cita.' });
  }

  const reservationId = `${req.params['id'] ?? ''}`.trim();

  if (!reservationId) {
    return res.status(400).json({ ok: false, error: 'ID de reserva inválido.' });
  }

  try {
    const reservation = await getReservationByIdForAdmin(reservationId);

    if (!reservation) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    if (reservation.adminStatus === 'rejected') {
      return res.status(409).json({ ok: false, error: 'La reserva ya está rechazada.' });
    }

    const updated = await updateReservationClientConfirmationStatus(
      reservationId,
      'confirmed',
      'salon',
    );

    if (!updated.ok) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error confirmando cita desde superadmin:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo confirmar la cita.' });
  }
});

app.get('/api/admin/bloqueos', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  try {
    const blockedPeriods = await listBlockedPeriodsForAdmin();
    return res.status(200).json({ ok: true, blockedPeriods });
  } catch (error) {
    console.error('Error listando bloqueos admin:', error);
    return res.status(500).json({ ok: false, error: 'No se pudieron listar los bloqueos.' });
  }
});

app.post('/api/admin/bloqueos', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const dateIso = `${req.body?.dateIso ?? ''}`;
  const startTime = `${req.body?.startTime ?? ''}`;
  const endTime = `${req.body?.endTime ?? ''}`;
  const reason = `${req.body?.reason ?? ''}`;
  const workerEmail = `${req.body?.workerEmail ?? ''}`.trim().toLowerCase();

  if (!dateIso || !startTime || !endTime) {
    return res.status(400).json({ ok: false, error: 'Fecha y rango horario son obligatorios.' });
  }

  try {
    const created = await createBlockedPeriodForAdmin({
      dateIso,
      startTime,
      endTime,
      reason,
      workerEmail: workerEmail || undefined,
    });

    if (!created.ok) {
      if (created.reason === 'invalid-time') {
        return res.status(400).json({
          ok: false,
          error:
            'Rango horario inválido. Usa tramos de 30 min en horario de servicio: martes a viernes 10:00-18:00 y sábados 09:00-13:00.',
        });
      }

      if (created.reason === 'reservation-conflict') {
        return res.status(409).json({
          ok: false,
          error: 'No se puede bloquear porque ya hay reservas en ese tramo.',
        });
      }

      return res.status(409).json({
        ok: false,
        error: 'Ese tramo ya estaba bloqueado total o parcialmente.',
      });
    }

    return res.status(200).json({ ok: true, blockId: created.blockId });
  } catch (error) {
    console.error('Error creando bloqueo admin:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo crear el bloqueo.' });
  }
});

app.delete('/api/admin/bloqueos/:id', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const blockId = `${req.params['id'] ?? ''}`;

  if (!blockId) {
    return res.status(400).json({ ok: false, error: 'ID de bloqueo inválido.' });
  }

  try {
    const deleted = await deleteBlockedPeriodForAdmin(blockId);

    if (!deleted.ok) {
      return res.status(404).json({ ok: false, error: 'Bloqueo no encontrado.' });
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error eliminando bloqueo admin:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo eliminar el bloqueo.' });
  }
});

app.get('/api/admin/dias-abiertos', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  try {
    const openDays = await listOpenDaysForAdmin();
    return res.status(200).json({ ok: true, openDays });
  } catch (error) {
    console.error('Error listando días abiertos:', error);
    return res.status(500).json({ ok: false, error: 'No se pudieron listar los días abiertos.' });
  }
});

app.post('/api/admin/dias-abiertos', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const dateIso = `${req.body?.dateIso ?? ''}`.trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) {
    return res.status(400).json({ ok: false, error: 'Fecha inválida.' });
  }

  if (dateIso < new Date().toISOString().slice(0, 10)) {
    return res.status(400).json({ ok: false, error: 'No se puede abrir un día pasado.' });
  }

  try {
    const opened = await openDayForAdmin(dateIso, session.email || null);

    if (!opened.ok) {
      return res.status(400).json({
        ok: false,
        error:
          opened.reason === 'not-closed-day'
            ? 'Ese día ya está abierto en el horario habitual.'
            : 'Fecha inválida.',
      });
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error abriendo día:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo abrir el día.' });
  }
});

app.delete('/api/admin/dias-abiertos/:dateIso', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const dateIso = `${req.params['dateIso'] ?? ''}`.trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) {
    return res.status(400).json({ ok: false, error: 'Fecha inválida.' });
  }

  try {
    const closed = await closeOpenedDayForAdmin(dateIso);

    if (!closed.ok) {
      if (closed.reason === 'reservation-conflict') {
        return res.status(409).json({
          ok: false,
          error: 'No se puede volver a cerrar el día porque ya tiene reservas.',
        });
      }

      return res.status(404).json({ ok: false, error: 'Ese día no estaba abierto.' });
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error cerrando día abierto:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo cerrar el día.' });
  }
});

app.get('/api/reservas/dias-abiertos', async (_req, res) => {
  try {
    const todayIso = new Date().toISOString().slice(0, 10);
    const openDays = (await listOpenDaysForAdmin())
      .map((item) => item.dateIso)
      .filter((dateIso) => dateIso >= todayIso);

    return res.status(200).json({ ok: true, openDays });
  } catch (error) {
    console.error('Error consultando días abiertos:', error);
    return res.status(500).json({ ok: false, error: 'No se pudieron consultar los días abiertos.' });
  }
});

app.patch('/api/admin/reservas/:id/payment', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const reservationId = `${req.params['id'] ?? ''}`;
  const paymentReceived = Boolean(req.body?.paymentReceived);
  const paymentMethod = req.body?.paymentMethod as string | undefined;
  const paymentAmountEuroRaw = Number(req.body?.priceEuro ?? NaN);
  const splitPaymentsRaw = Array.isArray(req.body?.splitPayments) ? req.body.splitPayments : [];
  const giftVoucherPaymentRaw =
    req.body?.giftVoucherPayment && typeof req.body.giftVoucherPayment === 'object'
      ? (req.body.giftVoucherPayment as { voucherId?: unknown; amountEuro?: unknown })
      : null;
  const giftVoucherId = `${giftVoucherPaymentRaw?.voucherId ?? ''}`.trim();
  const giftVoucherAmountRaw = Number(giftVoucherPaymentRaw?.amountEuro ?? 0);
  let redeemedVoucher: { clientId: string; voucherId: string; amountEuro: number } | null = null;
  let reservationPaymentPersisted = false;
  const paidItemIdsRaw = Array.isArray(req.body?.paidItemIds)
    ? req.body.paidItemIds.map((item: unknown) => `${item ?? ''}`.trim()).filter(Boolean)
    : [];

  if (!reservationId) {
    return res.status(400).json({ ok: false, error: 'ID de reserva inválido.' });
  }

  try {
    const reservations = await listReservationsForAdmin();
    const reservation = reservations.find((item) => item.id === reservationId);

    if (!reservation) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    if (paymentReceived && reservation.paymentReceived) {
      return res.status(409).json({ ok: false, error: 'La reserva ya estaba cobrada.' });
    }

    const parsedMeta = parseReservationMetaFromComments(reservation.additionalComments);
    const meta = parsedMeta.meta;
    const reservationPhone = `${reservation.customerPhone ?? ''}`.replace(/\D/g, '');
    const reservationEmail = `${reservation.customerEmail ?? ''}`.trim().toLowerCase();
    const voucherClient = meta?.linkedClientId
      ? (clientCardsById.get(meta.linkedClientId) ?? null)
      : (Array.from(clientCardsById.values()).find((card) => {
          const cardEmail = `${card.email ?? ''}`.trim().toLowerCase();
          const cardPhone = `${card.phone ?? ''}`.replace(/\D/g, '');
          return (
            (reservationEmail && cardEmail === reservationEmail) ||
            (reservationPhone && cardPhone === reservationPhone)
          );
        }) ?? null);
    const metaSummary = meta ? getReservationMetaSummary(meta) : null;
    const resolvedPriceEuro = Number(
      (metaSummary?.totalAmountEuro ?? getPackPriceByName(reservation.appointmentTypeName)).toFixed(
        2,
      ),
    );
    const availablePaymentItems = meta
      ? [
          ...meta.services.map((item, index) => ({
            id: `svc-${index}`,
            label: item.name,
            kind: 'service' as const,
            name: item.name,
            quantity: item.quantity,
            unitPriceEuro: item.unitPriceEuro,
            amount: Number((item.unitPriceEuro * item.quantity).toFixed(2)),
          })),
          ...meta.stock.map((item, index) => ({
            id: `stk-${index}`,
            label: `${item.productName} x${item.quantity}`,
            kind: 'stock' as const,
            name: item.productName,
            quantity: item.quantity,
            unitPriceEuro: item.unitPriceEuro,
            amount: Number((item.unitPriceEuro * item.quantity).toFixed(2)),
          })),
        ]
      : [
          {
            id: 'svc-main',
            label: reservation.appointmentTypeName,
            kind: 'service' as const,
            name: reservation.appointmentTypeName,
            quantity: 1,
            unitPriceEuro: resolvedPriceEuro,
            amount: Number(resolvedPriceEuro.toFixed(2)),
          },
        ];
    const selectedItems =
      paidItemIdsRaw.length > 0
        ? availablePaymentItems.filter((item) => paidItemIdsRaw.includes(item.id))
        : availablePaymentItems;
    const selectedItemsAmount = selectedItems.reduce((acc, item) => acc + item.amount, 0);
    const discountRaw =
      req.body?.discount && typeof req.body.discount === 'object'
        ? (req.body.discount as { type?: unknown; amount?: unknown; reason?: unknown })
        : null;
    const discountType =
      discountRaw?.type === 'percentage' || discountRaw?.type === 'fixed'
        ? discountRaw.type
        : null;
    const discountInputAmount = Number(discountRaw?.amount ?? 0);
    const discountReason = `${discountRaw?.reason ?? ''}`.trim().slice(0, 200);
    const discountOriginalAmount = Math.max(0, selectedItemsAmount - Math.max(0, Number(reservation.signalAmountEuro ?? 0)));
    const manualDiscountAmount =
      discountType && Number.isFinite(discountInputAmount) && discountInputAmount > 0
        ? Math.min(
            discountOriginalAmount,
            discountType === 'percentage'
              ? (discountOriginalAmount * discountInputAmount) / 100
              : discountInputAmount,
          )
        : 0;
    if (discountRaw && (!discountType || !Number.isFinite(discountInputAmount) || discountInputAmount < 0 ||
      (discountType === 'percentage' && discountInputAmount > 100))) {
      return res.status(400).json({ ok: false, error: 'El descuento manual no es válido.' });
    }
    const manualDiscount: DiscountMetadata | null = discountType && manualDiscountAmount > 0
      ? {
          type: discountType,
          amount: Number(manualDiscountAmount.toFixed(2)),
          originalAmountEuro: Number(discountOriginalAmount.toFixed(2)),
          finalAmountEuro: Number((discountOriginalAmount - manualDiscountAmount).toFixed(2)),
          reason: discountReason || undefined,
        }
      : null;
    const splitPayments: Array<{ method: 'efectivo' | 'tarjeta' | 'bizum'; amount: number }> =
      splitPaymentsRaw
        .map(
          (entry: unknown): { method: 'efectivo' | 'tarjeta' | 'bizum'; amount: number } | null => {
            if (!entry || typeof entry !== 'object') {
              return null;
            }

            const method = `${(entry as { method?: string }).method ?? ''}`.trim();
            const amountRaw = Number((entry as { amount?: number }).amount ?? NaN);
            const normalizedMethod =
              method === 'efectivo' || method === 'tarjeta' || method === 'bizum' ? method : null;
            const normalizedAmount =
              Number.isFinite(amountRaw) && amountRaw >= 0 ? Number(amountRaw.toFixed(2)) : null;

            return normalizedMethod && normalizedAmount !== null
              ? { method: normalizedMethod, amount: normalizedAmount }
              : null;
          },
        )
        .filter(
          (
            entry: { method: 'efectivo' | 'tarjeta' | 'bizum'; amount: number } | null,
          ): entry is { method: 'efectivo' | 'tarjeta' | 'bizum'; amount: number } => !!entry,
        );

    const expectedPaymentAmountEuro = Number(
      (selectedItemsAmount - Math.max(0, Number(reservation.signalAmountEuro ?? 0)) - manualDiscountAmount)
        .toFixed(2),
    );
    const paymentAmountEuro =
      Number.isFinite(paymentAmountEuroRaw) && paymentAmountEuroRaw >= 0
        ? Number(paymentAmountEuroRaw.toFixed(2))
        : expectedPaymentAmountEuro;
    if (manualDiscount && Math.abs(paymentAmountEuro - expectedPaymentAmountEuro) > 0.01) {
      return res.status(400).json({ ok: false, error: 'El importe no coincide con el descuento aplicado.' });
    }
    const giftVoucherAmountEuro = Number.isFinite(giftVoucherAmountRaw) && giftVoucherAmountRaw >= 0
      ? Number(giftVoucherAmountRaw.toFixed(2))
      : -1;
    if (
      giftVoucherAmountEuro < 0 ||
      (giftVoucherAmountEuro > 0 && (!giftVoucherId || !voucherClient || !paymentReceived))
    ) {
      return res.status(400).json({ ok: false, error: 'El bono no se puede aplicar a este pago.' });
    }
    const splitAmountEuro = splitPayments.reduce(
      (acc: number, item: { method: 'efectivo' | 'tarjeta' | 'bizum'; amount: number }) =>
        acc + item.amount,
      0,
    );
    const cashPaymentAmountEuro = splitPayments.length > 0
      ? Number(splitAmountEuro.toFixed(2))
      : Number(Math.max(0, paymentAmountEuro - giftVoucherAmountEuro).toFixed(2));
    const combinedPaymentAmountEuro = Number(
      (cashPaymentAmountEuro + giftVoucherAmountEuro).toFixed(2),
    );
    const signalAmountEuro = Math.max(0, Number(reservation.signalAmountEuro ?? 0));
    const finalChargeEuro = Math.max(0, Number(combinedPaymentAmountEuro.toFixed(2)));
    const receiptLineItems = selectedItems.map(
      (item): NonNullable<PaymentOperationDetail['lineItems']>[number] => ({
        kind: item.kind,
        name: item.name,
        quantity: item.quantity,
        unitPriceEuro: Number(item.unitPriceEuro.toFixed(2)),
        amount: Number(item.amount.toFixed(2)),
      }),
    );
    const receiptLineItemsTotal = receiptLineItems.reduce((sum, item) => sum + item.amount, 0);
    const receiptAdjustment = Number((finalChargeEuro - receiptLineItemsTotal).toFixed(2));
    if (Math.abs(receiptAdjustment) > 0.01) {
      receiptLineItems.push({
        kind: 'other',
        name: receiptAdjustment > 0 ? 'Ajuste de cobro' : 'Descuento aplicado',
        quantity: 1,
        unitPriceEuro: Math.abs(receiptAdjustment),
        amount: receiptAdjustment,
      });
    }
    const shouldAccumulate =
      paymentReceived &&
      !reservation.paymentReceived &&
      (cashPaymentAmountEuro > 0 || giftVoucherAmountEuro > 0);

    if (Math.abs(combinedPaymentAmountEuro - paymentAmountEuro) > 0.01) {
      return res.status(400).json({
        ok: false,
        error: 'Bono y métodos de pago deben cubrir el total completo.',
      });
    }

    if (
      cashPaymentAmountEuro > 0 &&
      splitPayments.length === 0 &&
      !['efectivo', 'tarjeta', 'bizum'].includes(`${paymentMethod ?? ''}`)
    ) {
      return res.status(400).json({ ok: false, error: 'Selecciona el método para el importe restante.' });
    }

    if (paymentReceived && giftVoucherAmountEuro > 0 && voucherClient) {
      const redemption = await redeemClientGiftVoucher(
        voucherClient.id,
        giftVoucherId,
        giftVoucherAmountEuro,
        `Cita ${reservation.appointmentTypeName} (${reservation.dateIso} ${reservation.startTime})`,
        session.email,
        reservationId,
      );
      if (!redemption.ok) {
        const error = redemption.reason === 'insufficient'
          ? `Saldo insuficiente en el bono: ${(redemption.balanceEuro ?? 0).toFixed(2)} €.`
          : 'El bono seleccionado no está disponible en la ficha de esta clienta.';
        return res.status(409).json({ ok: false, error });
      }
      redeemedVoucher = {
        clientId: voucherClient.id,
        voucherId: giftVoucherId,
        amountEuro: giftVoucherAmountEuro,
      };
    }

    if (shouldAccumulate && meta?.stock?.length) {
      const stockUpdate = await applyReservationStockOutput(meta);

      if (!stockUpdate.ok) {
        if (redeemedVoucher && voucherClient) {
          await refundClientGiftVoucherRedemption(
            voucherClient.id,
            redeemedVoucher.voucherId,
            redeemedVoucher.amountEuro,
            'Salida de stock de reserva fallida',
            session.email,
            reservationId,
          );
          redeemedVoucher = null;
        }
        return res.status(409).json({ ok: false, error: stockUpdate.error });
      }
    }

    const resolvedPaymentMethod =
      splitPayments.length > 0
        ? splitPayments[0].method
        : paymentMethod === 'efectivo' || paymentMethod === 'tarjeta' || paymentMethod === 'bizum'
          ? paymentMethod
          : undefined;

    const paidItemsForMeta = selectedItems.map((item) => ({
      id: item.id,
      label: item.label,
      amountEuro: Number(item.amount.toFixed(2)),
    }));
    const previousPaymentSummary = meta?.paymentSummary;
    const previousFinalPaymentAmountEuro = reservation.paymentReceived
      ? 0
      : Math.max(0, Number(previousPaymentSummary?.finalPaymentAmountEuro ?? 0));
    const nextFinalPaymentAmountEuro = Number(
      (previousFinalPaymentAmountEuro + combinedPaymentAmountEuro).toFixed(2),
    );
    const mergedPaidItemIds = Array.from(
      new Set([
        ...(previousPaymentSummary?.paidItemIds ?? []),
        ...selectedItems.map((item) => item.id),
      ]),
    );
    const mergedPaidItemsById = new Map<
      string,
      { id: string; label: string; amountEuro: number }
    >();
    (previousPaymentSummary?.paidItems ?? []).forEach((item) => {
      mergedPaidItemsById.set(item.id, {
        id: item.id,
        label: item.label,
        amountEuro: Number(Math.max(0, Number(item.amountEuro ?? 0)).toFixed(2)),
      });
    });
    paidItemsForMeta.forEach((item) => {
      mergedPaidItemsById.set(item.id, item);
    });
    const normalizedCurrentSplit =
      splitPayments.length > 0
        ? splitPayments
        : resolvedPaymentMethod && cashPaymentAmountEuro > 0
          ? [
              {
                method: resolvedPaymentMethod,
                  amount: Number(cashPaymentAmountEuro.toFixed(2)),
              },
            ]
          : [];
    const splitTotalsByMethod = new Map<'efectivo' | 'tarjeta' | 'bizum', number>();
    [...(previousPaymentSummary?.splitPayments ?? []), ...normalizedCurrentSplit].forEach(
      (entry) => {
        const current = splitTotalsByMethod.get(entry.method) ?? 0;
        splitTotalsByMethod.set(entry.method, Number((current + entry.amount).toFixed(2)));
      },
    );
    const mergedSplitPayments = Array.from(splitTotalsByMethod.entries())
      .filter(([, amount]) => amount > 0)
      .map(([method, amount]) => ({ method, amount: Number(amount.toFixed(2)) }));
    const mergedGiftVoucherPayments = [
      ...(previousPaymentSummary?.giftVoucherPayments ?? []),
      ...(redeemedVoucher
        ? [{ voucherId: redeemedVoucher.voucherId, amountEuro: redeemedVoucher.amountEuro }]
        : []),
    ];
    const nowIso = new Date().toISOString();
    const baseMeta =
      meta ??
      buildDefaultReservationMeta({
        appointmentTypeName: reservation.appointmentTypeName,
        durationMinutes: reservation.durationMinutes,
        requiresReservationSignal: requiresReservationSignalByName(reservation.appointmentTypeName),
      });
    const nextMeta: ReservationMetaPayload = {
      ...baseMeta,
      paymentSummary: paymentReceived
        ? {
            paidItemIds: mergedPaidItemIds,
            paidItems: Array.from(mergedPaidItemsById.values()),
            splitPayments: mergedSplitPayments,
            giftVoucherPayments: mergedGiftVoucherPayments,
            finalPaymentMethod:
              mergedSplitPayments.length === 1
                ? mergedSplitPayments[0].method
                : (resolvedPaymentMethod ?? previousPaymentSummary?.finalPaymentMethod ?? null),
            finalPaymentAmountEuro: nextFinalPaymentAmountEuro,
            registeredAtIso: nowIso,
            registeredByEmail: session.email || undefined,
            discount: manualDiscount,
          }
        : undefined,
    };
    const nextAdditionalComments = composeReservationCommentsWithMeta(
      parsedMeta.plainComments,
      nextMeta,
    );
    const detailsSaved = await updateReservationDetailsByAdmin(reservationId, {
      appointmentTypeName: reservation.appointmentTypeName,
      customerName: reservation.customerName,
      customerPhone: reservation.customerPhone,
      customerEmail: reservation.customerEmail,
      additionalComments: nextAdditionalComments,
    });

    if (!detailsSaved.ok) {
      if (redeemedVoucher) {
        await refundClientGiftVoucherRedemption(
          redeemedVoucher.clientId,
          redeemedVoucher.voucherId,
          redeemedVoucher.amountEuro,
          `Cita ${reservation.appointmentTypeName}`,
          session.email,
          reservationId,
        );
        redeemedVoucher = null;
      }
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    const updated = await updateReservationPaymentReceived(reservationId, paymentReceived, {
      paymentMethod: resolvedPaymentMethod,
      paymentAmountEuro: paymentReceived ? nextFinalPaymentAmountEuro : combinedPaymentAmountEuro,
    });

    if (!updated.ok) {
      if (redeemedVoucher) {
        await refundClientGiftVoucherRedemption(
          redeemedVoucher.clientId,
          redeemedVoucher.voucherId,
          redeemedVoucher.amountEuro,
          `Cita ${reservation.appointmentTypeName}`,
          session.email,
          reservationId,
        );
        redeemedVoucher = null;
      }
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }
    reservationPaymentPersisted = true;

    if (shouldAccumulate && (cashPaymentAmountEuro > 0 || giftVoucherAmountEuro > 0)) {
      const todayIso = new Date().toISOString().slice(0, 10);
      const signalPaymentMethodLabel =
        reservation.signalPaymentMethod === 'efectivo'
          ? 'efectivo'
          : reservation.signalPaymentMethod === 'tarjeta'
            ? 'tarjeta'
            : reservation.signalPaymentMethod === 'bizum'
              ? 'bizum'
              : reservation.signalPaymentMethod === 'bono'
                ? 'bono regalo'
                : null;
      const signalDateLabel = reservation.signalReceivedAtIso
        ? new Date(reservation.signalReceivedAtIso).toISOString().slice(0, 10)
        : null;
      const signalInfoSuffix =
        signalAmountEuro > 0
          ? ` · Señal previa: ${signalAmountEuro.toFixed(2)} €${signalPaymentMethodLabel ? ` (${signalPaymentMethodLabel})` : ''}${signalDateLabel ? ` cobrada el ${signalDateLabel}` : ''}`
          : '';
      const paidItemsSuffix =
        selectedItems.length > 0
          ? ` · Conceptos: ${selectedItems.map((item) => item.label).join(', ')}`
          : '';
      const giftVoucherSuffix = redeemedVoucher
        ? ` · Bono regalo aplicado: ${redeemedVoucher.amountEuro.toFixed(2)} €`
        : '';
      const cashBreakdown = splitPayments.length > 0
        ? splitPayments
        : resolvedPaymentMethod && cashPaymentAmountEuro > 0
          ? [{ method: resolvedPaymentMethod, amount: cashPaymentAmountEuro }]
          : [];

      const paymentOperation = {
        operationType: 'reservation_payment' as const,
        concept: `Pago final cita: ${reservation.customerName} · ${reservation.appointmentTypeName} · ${reservation.dateIso} ${reservation.startTime}${signalInfoSuffix}${paidItemsSuffix}${giftVoucherSuffix}`,
        performedByEmail: session.email,
        paymentType: 'final' as const,
        clientCardId: meta?.linkedClientId,
        clientName: reservation.customerName,
        reservationId,
        reservationDateIso: reservation.dateIso,
        reservationStartTime: reservation.startTime,
        appointmentTypeName: reservation.appointmentTypeName,
        lineItems: receiptLineItems,
        discount: manualDiscount,
        voucherAmountEuro: giftVoucherAmountEuro,
        totalCoveredAmountEuro: finalChargeEuro,
        voucherPayments: redeemedVoucher && voucherClient
          ? [{
              voucherId: redeemedVoucher.voucherId,
              amountEuro: redeemedVoucher.amountEuro,
              clientName: voucherClient.fullName,
            }]
          : undefined,
      };

      const cashMethod = cashBreakdown[0]?.method ?? resolvedPaymentMethod ?? 'efectivo';
      addPaymentToDailySummary(todayIso, cashMethod, cashPaymentAmountEuro, {
        ...paymentOperation,
        paymentBreakdown: cashBreakdown,
      });
    }

    if (paymentReceived) {
      const normalizePhone = (value: string): string => `${value}`.replace(/\D/g, '');
      const linkedClientId = nextMeta.linkedClientId;
      const reservationEmail = `${reservation.customerEmail ?? ''}`.trim().toLowerCase();
      const reservationPhone = normalizePhone(reservation.customerPhone ?? '');
      const targetCard = linkedClientId
        ? (clientCardsById.get(linkedClientId) ?? null)
        : (Array.from(clientCardsById.values()).find((card) => {
            const cardEmail = `${card.email ?? ''}`.trim().toLowerCase();
            const cardPhone = normalizePhone(card.phone ?? '');

            return (
              (reservationEmail && cardEmail && reservationEmail === cardEmail) ||
              (reservationPhone && cardPhone && reservationPhone === cardPhone)
            );
          }) ?? null);

      if (targetCard) {
        const serviceTargets = selectedItems
          .filter((item) => item.id.startsWith('svc-'))
          .map((item) => {
            const index = Number(item.id.replace('svc-', ''));
            const serviceMeta = Number.isFinite(index) ? nextMeta.services[index] : null;
            const quantity = Math.max(1, Number(serviceMeta?.quantity ?? 1));

            return {
              name: serviceMeta?.name ?? item.label,
              quantity,
              unitPriceEuro: Number(
                Math.max(0, Number(serviceMeta?.unitPriceEuro ?? item.amount / quantity)).toFixed(2),
              ),
            };
          });

        const splitLabel =
          splitPayments.length > 0
            ? splitPayments
                .map((entry) => `${entry.amount.toFixed(2)} € ${entry.method}`)
                .join(' + ')
            : `${combinedPaymentAmountEuro.toFixed(2)} € ${resolvedPaymentMethod ?? 'sin método'}`;
        const signalLabel =
          signalAmountEuro > 0
            ? ` · señal ${signalAmountEuro.toFixed(2)} €${reservation.signalPaymentMethod ? ` (${reservation.signalPaymentMethod})` : ''}`
            : '';
        const paymentNote = `Cobrada desde agenda (${reservation.dateIso} ${reservation.startTime}) · final ${splitLabel}${signalLabel}`;

        const remainingTargets = new Map<string, number>();
        const chargedUnitPriceByName = new Map<string, number>();
        serviceTargets.forEach((target) => {
          const current = remainingTargets.get(target.name) ?? 0;
          remainingTargets.set(target.name, current + target.quantity);
          chargedUnitPriceByName.set(target.name, target.unitPriceEuro);
        });

        const nextTreatments = (targetCard.treatments ?? []).map((treatment) => {
          if (treatment.paymentMethod) {
            return treatment;
          }

          const pending = remainingTargets.get(treatment.name) ?? 0;

          if (pending <= 0) {
            return treatment;
          }

          remainingTargets.set(treatment.name, pending - 1);
          // La ficha refleja el precio realmente cobrado (p. ej. tratamiento dentro de pack).
          const chargedUnitPrice = chargedUnitPriceByName.get(treatment.name);
          return {
            ...treatment,
            paymentMethod: resolvedPaymentMethod ?? treatment.paymentMethod ?? 'efectivo',
            priceEuro:
              chargedUnitPrice !== undefined
                ? chargedUnitPrice
                : treatment.priceEuro !== undefined
                  ? Number(Math.max(0, treatment.priceEuro).toFixed(2))
                  : undefined,
            note: treatment.note ? `${treatment.note} · ${paymentNote}` : paymentNote,
          };
        });

        const updatedCard: ClientCardItem = {
          ...targetCard,
          treatments: nextTreatments,
        };

        try {
          await saveClientCardToDb(updatedCard);
          clientCardsById.set(updatedCard.id, updatedCard);
          void persistClientCardsToDisk();
        } catch (error) {
          console.error('Error sincronizando cobro de agenda en ficha clienta:', error);
        }
      }
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    if (redeemedVoucher && !reservationPaymentPersisted) {
      await refundClientGiftVoucherRedemption(
        redeemedVoucher.clientId,
        redeemedVoucher.voucherId,
        redeemedVoucher.amountEuro,
        'Pago final de reserva fallido',
        session.email,
        reservationId,
      ).catch((refundError: unknown) => {
        console.error('No se pudo reintegrar el bono tras fallar el cobro:', refundError);
      });
    }
    console.error('Error actualizando pago de reserva:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo actualizar el pago.' });
  }
});

app.patch('/api/admin/reservas/:id/stock-line', async (req, res) => {
  const session = getAuthSession(req.headers.cookie);
  const superadminSession = isSuperadminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const reservationId = `${req.params['id'] ?? ''}`.trim();
  const productId = `${req.body?.productId ?? ''}`.trim();
  const clientCardId = `${req.body?.clientCardId ?? ''}`.trim();
  const quantity = Math.max(1, Math.floor(Number(req.body?.quantity ?? 1) || 1));

  if (!reservationId) {
    return res.status(400).json({ ok: false, error: 'ID de reserva inválido.' });
  }

  if (!productId) {
    return res.status(400).json({ ok: false, error: 'Selecciona un producto de stock.' });
  }

  try {
    const reservations = await listReservationsForAdmin();
    const reservation = reservations.find((item) => item.id === reservationId);

    if (!reservation) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    if (reservation.adminStatus === 'rejected') {
      return res
        .status(409)
        .json({ ok: false, error: 'No se puede editar una reserva cancelada.' });
    }

    const product = stockProductsById.get(productId);

    if (!product) {
      return res.status(404).json({ ok: false, error: 'Producto no encontrado en almacén.' });
    }

    if (!product.isSellable) {
      return res
        .status(409)
        .json({ ok: false, error: 'El producto seleccionado no está habilitado para venta.' });
    }

    if (product.quantity < quantity) {
      return res.status(409).json({
        ok: false,
        error: `No hay stock suficiente de ${product.productName}. Disponible: ${product.quantity}.`,
      });
    }

    const parsed = parseReservationMetaFromComments(reservation.additionalComments);
    const fallbackMeta = buildDefaultReservationMeta({
      appointmentTypeName: reservation.appointmentTypeName,
      durationMinutes: reservation.durationMinutes,
      requiresReservationSignal: requiresReservationSignalByName(reservation.appointmentTypeName),
      linkedClientId: clientCardId || undefined,
    });
    const baseMeta = parsed.meta ?? fallbackMeta;
    const nextStock = [...baseMeta.stock];
    const existingStockIndex = nextStock.findIndex((item) => item.productId === product.id);

    if (existingStockIndex >= 0) {
      const currentItem = nextStock[existingStockIndex];
      nextStock[existingStockIndex] = {
        ...currentItem,
        quantity: currentItem.quantity + quantity,
        unitPriceEuro: Math.max(0, Number(product.price || currentItem.unitPriceEuro || 0)),
      };
    } else {
      nextStock.push({
        id: `stk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        productId: product.id,
        productName: product.productName,
        quantity,
        unitPriceEuro: Math.max(0, Number(product.price || 0)),
      });
    }

    const updatedMeta: ReservationMetaPayload = {
      version: 1,
      linkedClientId: clientCardId || baseMeta.linkedClientId,
      services: baseMeta.services,
      stock: nextStock,
      paymentSummary: baseMeta.paymentSummary,
    };

    const updatedProduct = normalizeStockProduct({
      ...product,
      quantity: product.quantity - quantity,
    });

    try {
      await saveStockProductToDb(updatedProduct);
    } catch (error) {
      console.error('Error persistiendo stock tras añadir producto a reserva:', error);
      return res.status(500).json({
        ok: false,
        error: 'No se pudo actualizar el stock del almacén. Intenta de nuevo.',
      });
    }

    stockProductsById.set(product.id, updatedProduct);
    recordStockMovement(
      updatedProduct,
      product.quantity,
      updatedProduct.quantity,
      'reserva',
      session.email,
    );
    void persistStockProductsToDisk();
    await triggerLowStockNotificationIfNeeded(updatedProduct, product.quantity);

    const summary = getReservationMetaSummary(updatedMeta);
    const additionalComments = composeReservationCommentsWithMeta(
      parsed.plainComments,
      updatedMeta,
    );

    const updated = await updateReservationDetailsByAdmin(reservationId, {
      appointmentTypeName: summary.appointmentTypeName || reservation.appointmentTypeName,
      customerName: reservation.customerName,
      customerPhone: reservation.customerPhone,
      customerEmail: reservation.customerEmail,
      additionalComments,
    });

    if (!updated.ok) {
      if (updated.reason === 'not-found') {
        return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
      }

      return res.status(409).json({
        ok: false,
        error: 'No se pudo actualizar la reserva con el producto seleccionado.',
      });
    }

    await tryNormalizeLegacyReservationSchedule(
      {
        id: reservation.id,
        dateIso: reservation.dateIso,
        startTime: reservation.startTime,
        endTime: reservation.endTime,
        durationMinutes: reservation.durationMinutes,
      },
      {
        appointmentTypeName: summary.appointmentTypeName || reservation.appointmentTypeName,
        customerName: reservation.customerName,
        customerPhone: reservation.customerPhone,
        customerEmail: reservation.customerEmail,
        additionalComments,
      },
      {
        allowClosedSchedule: superadminSession.isSuperadmin,
        maxConcurrentReservations: getMaxConcurrentReservationsForSlot(),
      },
    );

    if (reservation.paymentReceived) {
      const reopened = await updateReservationPaymentReceived(reservationId, false);

      if (!reopened.ok) {
        return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
      }
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error añadiendo producto de stock a reserva:', error);
    return res
      .status(500)
      .json({ ok: false, error: 'No se pudo añadir el producto a la reserva.' });
  }
});

app.patch('/api/admin/reservas/:id/stock-line/:productId', async (req, res) => {
  const session = getAuthSession(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const reservationId = `${req.params['id'] ?? ''}`.trim();
  const productId = `${req.params['productId'] ?? ''}`.trim();
  const hasQuantity = req.body?.quantity !== undefined && req.body?.quantity !== null;
  const nextQuantityRaw = Math.floor(Number(req.body?.quantity ?? NaN));
  const rawPrice = Number(req.body?.unitPriceEuro ?? NaN);
  const hasPrice = Number.isFinite(rawPrice) && rawPrice >= 0;

  if (!reservationId || !productId) {
    return res.status(400).json({ ok: false, error: 'Datos inválidos.' });
  }

  if (hasQuantity && (!Number.isFinite(nextQuantityRaw) || nextQuantityRaw <= 0)) {
    return res.status(400).json({ ok: false, error: 'Cantidad inválida.' });
  }

  if (!hasQuantity && !hasPrice) {
    return res.status(400).json({ ok: false, error: 'Indica cantidad o precio.' });
  }

  try {
    const reservations = await listReservationsForAdmin();
    const reservation = reservations.find((item) => item.id === reservationId);

    if (!reservation) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    const parsed = parseReservationMetaFromComments(reservation.additionalComments);
    const baseMeta = parsed.meta;

    if (!baseMeta) {
      return res.status(404).json({ ok: false, error: 'La reserva no tiene productos añadidos.' });
    }

    const stockIndex = baseMeta.stock.findIndex((item) => item.productId === productId);

    if (stockIndex < 0) {
      return res.status(404).json({ ok: false, error: 'Producto no encontrado en la reserva.' });
    }

    const currentLine = baseMeta.stock[stockIndex];
    const nextQuantity = hasQuantity ? nextQuantityRaw : currentLine.quantity;
    const deltaQuantity = nextQuantity - currentLine.quantity;
    const product = stockProductsById.get(productId);

    if (deltaQuantity > 0) {
      if (!product) {
        return res.status(404).json({ ok: false, error: 'Producto no encontrado en almacén.' });
      }

      if (product.quantity < deltaQuantity) {
        return res.status(409).json({
          ok: false,
          error: `No hay stock suficiente de ${product.productName}. Disponible: ${product.quantity}.`,
        });
      }
    }

    if (product && deltaQuantity !== 0) {
      const updatedProduct = normalizeStockProduct({
        ...product,
        quantity: product.quantity - deltaQuantity,
      });

      try {
        await saveStockProductToDb(updatedProduct);
      } catch (error) {
        console.error('Error persistiendo stock tras modificar línea de reserva:', error);
        return res.status(500).json({
          ok: false,
          error: 'No se pudo actualizar el stock del almacén. Intenta de nuevo.',
        });
      }

      stockProductsById.set(updatedProduct.id, updatedProduct);
      recordStockMovement(
        updatedProduct,
        product.quantity,
        updatedProduct.quantity,
        'reserva',
        session.email,
      );
      void persistStockProductsToDisk();
    }

    const nextStock = [...baseMeta.stock];
    nextStock[stockIndex] = {
      ...currentLine,
      quantity: nextQuantity,
      unitPriceEuro: hasPrice ? Number(rawPrice.toFixed(2)) : currentLine.unitPriceEuro,
    };

    const updatedMeta: ReservationMetaPayload = {
      ...baseMeta,
      stock: nextStock,
    };
    const summary = getReservationMetaSummary(updatedMeta);
    const additionalComments = composeReservationCommentsWithMeta(
      parsed.plainComments,
      updatedMeta,
    );

    const updated = await updateReservationDetailsByAdmin(reservationId, {
      appointmentTypeName: summary.appointmentTypeName || reservation.appointmentTypeName,
      customerName: reservation.customerName,
      customerPhone: reservation.customerPhone,
      customerEmail: reservation.customerEmail,
      additionalComments,
    });

    if (!updated.ok) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error modificando producto de stock en reserva:', error);
    return res
      .status(500)
      .json({ ok: false, error: 'No se pudo modificar el producto de la reserva.' });
  }
});

app.delete('/api/admin/reservas/:id/stock-line/:productId', async (req, res) => {
  const session = getAuthSession(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const reservationId = `${req.params['id'] ?? ''}`.trim();
  const productId = `${req.params['productId'] ?? ''}`.trim();

  if (!reservationId || !productId) {
    return res.status(400).json({ ok: false, error: 'Datos inválidos.' });
  }

  try {
    const reservations = await listReservationsForAdmin();
    const reservation = reservations.find((item) => item.id === reservationId);

    if (!reservation) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    const parsed = parseReservationMetaFromComments(reservation.additionalComments);
    const baseMeta = parsed.meta;

    if (!baseMeta) {
      return res.status(404).json({ ok: false, error: 'La reserva no tiene productos añadidos.' });
    }

    const stockIndex = baseMeta.stock.findIndex((item) => item.productId === productId);

    if (stockIndex < 0) {
      return res.status(404).json({ ok: false, error: 'Producto no encontrado en la reserva.' });
    }

    const removedLine = baseMeta.stock[stockIndex];
    const product = stockProductsById.get(productId);

    if (product) {
      const updatedProduct = normalizeStockProduct({
        ...product,
        quantity: product.quantity + removedLine.quantity,
      });

      try {
        await saveStockProductToDb(updatedProduct);
      } catch (error) {
        console.error('Error persistiendo stock tras eliminar línea de reserva:', error);
        return res.status(500).json({
          ok: false,
          error: 'No se pudo actualizar el stock del almacén. Intenta de nuevo.',
        });
      }

      stockProductsById.set(updatedProduct.id, updatedProduct);
      recordStockMovement(
        updatedProduct,
        product.quantity,
        updatedProduct.quantity,
        'reserva',
        session.email,
      );
      void persistStockProductsToDisk();
    }

    const nextStock = baseMeta.stock.filter((item) => item.productId !== productId);
    const updatedMeta: ReservationMetaPayload = {
      ...baseMeta,
      stock: nextStock,
    };
    const summary = getReservationMetaSummary(updatedMeta);
    const additionalComments = composeReservationCommentsWithMeta(
      parsed.plainComments,
      updatedMeta,
    );

    const updated = await updateReservationDetailsByAdmin(reservationId, {
      appointmentTypeName: summary.appointmentTypeName || reservation.appointmentTypeName,
      customerName: reservation.customerName,
      customerPhone: reservation.customerPhone,
      customerEmail: reservation.customerEmail,
      additionalComments,
    });

    if (!updated.ok) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error eliminando producto de stock de reserva:', error);
    return res
      .status(500)
      .json({ ok: false, error: 'No se pudo eliminar el producto de la reserva.' });
  }
});

app.patch('/api/admin/reservas/:id/service-line', async (req, res) => {
  const session = getAuthSession(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const reservationId = `${req.params['id'] ?? ''}`.trim();
  const name = `${req.body?.name ?? ''}`.trim().slice(0, 80);
  const durationMinutes = Math.max(0, Math.floor(Number(req.body?.durationMinutes ?? 0) || 0));
  const rawPrice = Number(req.body?.unitPriceEuro ?? NaN);
  const lineType: 'pack' | 'treatment' = req.body?.type === 'pack' ? 'pack' : 'treatment';

  if (!reservationId || !name) {
    return res.status(400).json({ ok: false, error: 'Selecciona un tratamiento válido.' });
  }

  try {
    const reservations = await listReservationsForAdmin();
    const reservation = reservations.find((item) => item.id === reservationId);

    if (!reservation) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    if (reservation.adminStatus === 'rejected') {
      return res
        .status(409)
        .json({ ok: false, error: 'No se puede editar una reserva cancelada.' });
    }

    const parsed = parseReservationMetaFromComments(reservation.additionalComments);
    const baseMeta =
      parsed.meta ??
      buildDefaultReservationMeta({
        appointmentTypeName: reservation.appointmentTypeName,
        durationMinutes: reservation.durationMinutes,
        requiresReservationSignal: requiresReservationSignalByName(
          reservation.appointmentTypeName,
        ),
      });
    const insidePack = baseMeta.services.some((item) => item.type === 'pack');
    const unitPriceEuro = Number.isFinite(rawPrice)
      ? Math.max(0, Number(rawPrice.toFixed(2)))
      : getServicePriceByName(name, lineType === 'treatment' && insidePack);

    const updatedMeta: ReservationMetaPayload = {
      ...baseMeta,
      services: [
        ...baseMeta.services,
        {
          id: `svc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          type: lineType,
          name,
          quantity: 1,
          durationMinutes,
          unitPriceEuro,
          requiresReservationSignal: false,
        },
      ],
    };
    const summary = getReservationMetaSummary(updatedMeta);
    const additionalComments = composeReservationCommentsWithMeta(
      parsed.plainComments,
      updatedMeta,
    );

    const updated = await updateReservationDetailsByAdmin(reservationId, {
      appointmentTypeName: summary.appointmentTypeName || reservation.appointmentTypeName,
      customerName: reservation.customerName,
      customerPhone: reservation.customerPhone,
      customerEmail: reservation.customerEmail,
      additionalComments,
    });

    if (!updated.ok) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    if (reservation.paymentReceived) {
      const reopened = await updateReservationPaymentReceived(reservationId, false);

      if (!reopened.ok) {
        return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
      }
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error añadiendo tratamiento a reserva:', error);
    return res
      .status(500)
      .json({ ok: false, error: 'No se pudo añadir el tratamiento a la reserva.' });
  }
});

// Cambia el precio de una línea de servicio de la cita (incluida la principal) antes de cobrar.
app.patch('/api/admin/reservas/:id/service-line/:lineId', async (req, res) => {
  const session = getAuthSession(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const reservationId = `${req.params['id'] ?? ''}`.trim();
  const lineId = `${req.params['lineId'] ?? ''}`.trim();
  const rawPrice = Number(req.body?.unitPriceEuro ?? NaN);

  if (!reservationId || !lineId) {
    return res.status(400).json({ ok: false, error: 'Datos inválidos.' });
  }

  if (!Number.isFinite(rawPrice) || rawPrice < 0) {
    return res.status(400).json({ ok: false, error: 'Precio inválido.' });
  }

  try {
    const reservations = await listReservationsForAdmin();
    const reservation = reservations.find((item) => item.id === reservationId);

    if (!reservation) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    if (reservation.paymentReceived) {
      return res
        .status(409)
        .json({ ok: false, error: 'La cita ya está cobrada; no se puede cambiar el precio.' });
    }

    const parsed = parseReservationMetaFromComments(reservation.additionalComments);
    const baseMeta =
      parsed.meta ??
      buildDefaultReservationMeta({
        appointmentTypeName: reservation.appointmentTypeName,
        durationMinutes: reservation.durationMinutes,
        requiresReservationSignal: requiresReservationSignalByName(
          reservation.appointmentTypeName,
        ),
      });
    let lineIndex = baseMeta.services.findIndex((item) => item.id === lineId);

    // Reservas antiguas sin meta: el cliente identifica la línea principal como svc-main-*.
    if (lineIndex < 0 && lineId.startsWith('svc-main') && baseMeta.services.length > 0) {
      lineIndex = 0;
    }

    if (lineIndex < 0) {
      return res.status(404).json({ ok: false, error: 'Servicio no encontrado en la reserva.' });
    }

    const nextServices = [...baseMeta.services];
    nextServices[lineIndex] = {
      ...nextServices[lineIndex],
      unitPriceEuro: Number(rawPrice.toFixed(2)),
    };
    const updatedMeta: ReservationMetaPayload = { ...baseMeta, services: nextServices };
    const additionalComments = composeReservationCommentsWithMeta(
      parsed.plainComments,
      updatedMeta,
    );

    const updated = await updateReservationDetailsByAdmin(reservationId, {
      appointmentTypeName: reservation.appointmentTypeName,
      customerName: reservation.customerName,
      customerPhone: reservation.customerPhone,
      customerEmail: reservation.customerEmail,
      additionalComments,
    });

    if (!updated.ok) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error cambiando precio de servicio en reserva:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo cambiar el precio del servicio.' });
  }
});

app.delete('/api/admin/reservas/:id/service-line/:lineId', async (req, res) => {
  const session = getAuthSession(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const reservationId = `${req.params['id'] ?? ''}`.trim();
  const lineId = `${req.params['lineId'] ?? ''}`.trim();

  if (!reservationId || !lineId) {
    return res.status(400).json({ ok: false, error: 'Datos inválidos.' });
  }

  try {
    const reservations = await listReservationsForAdmin();
    const reservation = reservations.find((item) => item.id === reservationId);

    if (!reservation) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    const parsed = parseReservationMetaFromComments(reservation.additionalComments);
    const baseMeta = parsed.meta;
    let lineIndex = baseMeta?.services.findIndex((item) => item.id === lineId) ?? -1;

    // Reservas antiguas sin id de línea: el cliente identifica la principal como svc-main-*.
    if (baseMeta && lineIndex < 0 && lineId.startsWith('svc-main') && baseMeta.services.length > 0) {
      lineIndex = 0;
    }

    if (!baseMeta || lineIndex < 0) {
      return res.status(404).json({ ok: false, error: 'Servicio no encontrado en la reserva.' });
    }

    if (reservation.paymentReceived) {
      return res
        .status(409)
        .json({ ok: false, error: 'La cita ya está cobrada; no se pueden quitar servicios.' });
    }

    // Se puede quitar el servicio principal (elegido por error) siempre que quede otro en la cita.
    if (baseMeta.services.length <= 1) {
      return res.status(409).json({
        ok: false,
        error:
          'La cita debe tener al menos un servicio. Añade primero el pack o tratamiento correcto y después quita este.',
      });
    }

    const updatedMeta: ReservationMetaPayload = {
      ...baseMeta,
      services: baseMeta.services.filter((_item, index) => index !== lineIndex),
    };
    const summary = getReservationMetaSummary(updatedMeta);
    const additionalComments = composeReservationCommentsWithMeta(
      parsed.plainComments,
      updatedMeta,
    );

    const updated = await updateReservationDetailsByAdmin(reservationId, {
      appointmentTypeName: summary.appointmentTypeName || reservation.appointmentTypeName,
      customerName: reservation.customerName,
      customerPhone: reservation.customerPhone,
      customerEmail: reservation.customerEmail,
      additionalComments,
    });

    if (!updated.ok) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error eliminando tratamiento de reserva:', error);
    return res
      .status(500)
      .json({ ok: false, error: 'No se pudo quitar el tratamiento de la reserva.' });
  }
});

app.patch('/api/admin/reservas/:id', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);
  const superadminSession = isSuperadminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const reservationId = `${req.params['id'] ?? ''}`.trim();
  const dateIso = `${req.body?.dateIso ?? ''}`.trim();
  const startTime = `${req.body?.startTime ?? ''}`.trim();
  const normalizedStartTime = normalizeReservationStartTimeForComparison(startTime);
  const durationMinutes = Number(req.body?.durationMinutes ?? NaN);
  const appointmentTypeName = `${req.body?.appointmentTypeName ?? ''}`.trim();
  const customerName = `${req.body?.customerName ?? ''}`.trim();
  const customerPhone = `${req.body?.customerPhone ?? ''}`.trim();
  const customerEmail = `${req.body?.customerEmail ?? ''}`.trim().toLowerCase();
  const hasRequestedWorker = Object.prototype.hasOwnProperty.call(req.body ?? {}, 'workerEmail');
  const requestedWorkerEmail = hasRequestedWorker
    ? normalizeWorkerEmail(req.body?.workerEmail)
    : '';
  const hasAdditionalComments = Object.prototype.hasOwnProperty.call(
    req.body ?? {},
    'additionalComments',
  );
  const additionalComments = hasAdditionalComments
    ? `${req.body?.additionalComments ?? ''}`.trim().slice(0, 500)
    : undefined;

  if (!reservationId) {
    return res.status(400).json({ ok: false, error: 'ID de reserva inválido.' });
  }

  if (
    !dateIso ||
    !normalizedStartTime ||
    !Number.isFinite(durationMinutes) ||
    durationMinutes <= 0 ||
    !appointmentTypeName ||
    !customerName ||
    !customerPhone
  ) {
    return res.status(400).json({ ok: false, error: 'Faltan datos para modificar la reserva.' });
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) {
    return res.status(400).json({ ok: false, error: 'Fecha inválida. Usa formato YYYY-MM-DD.' });
  }

  if (!/^\d{2}:\d{2}$/.test(normalizedStartTime)) {
    return res.status(400).json({ ok: false, error: 'Hora inválida. Usa formato HH:mm.' });
  }

  if (customerEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(customerEmail)) {
    return res.status(400).json({ ok: false, error: 'Email de cliente inválido.' });
  }

  try {
    const reservations = await listReservationsForAdmin();
    const currentReservation = reservations.find((item) => item.id === reservationId);

    if (!currentReservation) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    if (hasRequestedWorker) {
      if (!requestedWorkerEmail) {
        return res.status(400).json({ ok: false, error: 'Debes seleccionar una trabajadora.' });
      }

      const currentWorkerEmail = normalizeWorkerEmail(currentReservation.createdByEmail);
      if (requestedWorkerEmail !== currentWorkerEmail) {
        const assigneeUser = usersByEmail.get(requestedWorkerEmail);
        if (!isAssignableWorkerUser(assigneeUser)) {
          return res.status(400).json({ ok: false, error: 'La trabajadora seleccionada no es válida.' });
        }

        const currentUser = usersByEmail.get(session.email);
        const canManageAgenda =
          superadminSession.isSuperadmin ||
          Boolean(currentUser?.permissions?.includes('agenda_gestionar'));

        if (!canManageAgenda) {
          return res.status(403).json({
            ok: false,
            error: 'No tienes permisos para cambiar la trabajadora de la reserva.',
          });
        }
      }
    }

    const parsedCurrentMeta = parseReservationMetaFromComments(
      currentReservation.additionalComments,
    );
    const currentLinkedClientId = parsedCurrentMeta.meta?.linkedClientId ?? undefined;
    const incomingMeta =
      req.body && Object.prototype.hasOwnProperty.call(req.body, 'reservationMeta')
        ? sanitizeReservationMetaFromRequest(req.body?.reservationMeta, {
            appointmentTypeName,
            durationMinutes,
            requiresReservationSignal: Boolean(req.body?.requiresReservationSignal),
            linkedClientId: currentLinkedClientId,
          })
        : (parsedCurrentMeta.meta ??
          buildDefaultReservationMeta({
            appointmentTypeName: currentReservation.appointmentTypeName,
            durationMinutes: currentReservation.durationMinutes,
            requiresReservationSignal: requiresReservationSignalByName(
              currentReservation.appointmentTypeName,
            ),
            linkedClientId: currentLinkedClientId,
          }));

    let additionalCommentsWithMeta = additionalComments;

    if (hasAdditionalComments || req.body?.reservationMeta !== undefined) {
      additionalCommentsWithMeta = composeReservationCommentsWithMeta(
        additionalComments ?? parsedCurrentMeta.plainComments,
        incomingMeta,
      );
    }

    const currentComparableStartTime = normalizeReservationStartTimeForComparison(
      currentReservation.startTime,
    );
    const currentDurationFromRange = getDurationFromTimeRange(
      currentReservation.startTime,
      currentReservation.endTime,
    );
    const currentComparableDurationMinutes =
      currentDurationFromRange ?? currentReservation.durationMinutes;

    const isWorkerChange =
      hasRequestedWorker &&
      requestedWorkerEmail !== normalizeWorkerEmail(currentReservation.createdByEmail);
    const isScheduleChange =
      currentReservation.dateIso !== dateIso ||
      currentComparableStartTime !== normalizedStartTime ||
      currentComparableDurationMinutes !== durationMinutes ||
      isWorkerChange;

    if (!isScheduleChange) {
      const updatedDetails = await updateReservationDetailsByAdmin(reservationId, {
        appointmentTypeName,
        customerName,
        customerPhone,
        customerEmail,
        additionalComments: additionalCommentsWithMeta,
      });

      if (!updatedDetails.ok) {
        return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
      }

      await tryNormalizeLegacyReservationSchedule(
        {
          id: currentReservation.id,
          dateIso: currentReservation.dateIso,
          startTime: currentReservation.startTime,
          endTime: currentReservation.endTime,
          durationMinutes: currentReservation.durationMinutes,
        },
        {
          appointmentTypeName,
          customerName,
          customerPhone,
          customerEmail,
          additionalComments: additionalCommentsWithMeta,
        },
        {
          allowClosedSchedule: superadminSession.isSuperadmin,
          maxConcurrentReservations: getMaxConcurrentReservationsForSlot(),
        },
      );

      return res.status(200).json({ ok: true });
    }

    const updated = await updateReservationByAdmin(
      reservationId,
      {
        dateIso,
        startTime: normalizedStartTime,
        durationMinutes,
        workerEmail: hasRequestedWorker ? requestedWorkerEmail : undefined,
        appointmentTypeName,
        customerName,
        customerPhone,
        customerEmail,
        additionalComments: additionalCommentsWithMeta,
      },
      {
        allowClosedSchedule: superadminSession.isSuperadmin,
        maxConcurrentReservations: getMaxConcurrentReservationsForSlot(),
      },
    );

    if (!updated.ok) {
      if (updated.reason === 'not-found') {
        return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
      }

      if (updated.reason === 'invalid-time') {
        return res.status(400).json({
          ok: false,
          error:
            'Horario inválido. Usa tramos de 30 min en horario de servicio: martes a viernes 10:00-18:00, sábados 09:00-13:00 y cierre de 14:00 a 15:00.',
        });
      }

      if (updated.reason === 'blocked-conflict') {
        return res.status(409).json({
          ok: false,
          error: 'No se puede mover la cita porque ese tramo está bloqueado.',
        });
      }

      return res.status(409).json({
        ok: false,
        error: 'No se puede mover la cita porque hay conflicto con otra reserva.',
      });
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error modificando reserva admin:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo modificar la reserva.' });
  }
});

const formatMinutesAsTime = (minutes: number): string =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

const describeReservationCreateConflict = (
  reason: ReservationCreateConflictReason,
  context: { dateIso: string; time: string; durationMinutes: number; isSuperadmin: boolean },
): string => {
  const [hours, minutes] = context.time.split(':').map(Number);
  const startMinutes = hours * 60 + minutes;
  const endLabel = formatMinutesAsTime(startMinutes + context.durationMinutes);

  switch (reason) {
    case 'after-closing': {
      const closingMinutes = getClosingMinutesForDate(context.dateIso);
      const closingLabel = closingMinutes !== null ? formatMinutesAsTime(closingMinutes) : '';
      return `La cita terminaría a las ${endLabel}${closingLabel ? `, después de la hora de cierre (${closingLabel})` : ''}. Reduce la duración o adelanta la hora.`;
    }
    case 'recurring-closed':
      return `La cita (${context.time}–${endLabel}) pasa por una franja cerrada del salón (mediodía o día de cierre). Cambia la hora, la duración o la fecha.`;
    case 'blocked':
      return `La franja ${context.time}–${endLabel} coincide con horas bloqueadas manualmente. Cambia la hora o quita el bloqueo.`;
    case 'worker-conflict':
      return `La trabajadora seleccionada ya tiene otra cita entre ${context.time} y ${endLabel}. Cambia la hora, la duración o la trabajadora.`;
    case 'slot-conflict':
    default:
      return context.isSuperadmin
        ? `Ya existe otra cita entre ${context.time} y ${endLabel}. Cambia la hora o la duración.`
        : `Ese horario (${context.time}–${endLabel}) ya no está disponible. Cambia la hora o la duración.`;
  }
};

app.post('/api/admin/reservas', async (req, res) => {
  const session = getAuthSession(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const currentUser = session.email ? usersByEmail.get(session.email) : null;
  const isSuperadmin = session.role === 'superadmin';
  const canCreateManualReservation =
    isSuperadmin || Boolean(currentUser?.permissions?.includes('agenda_gestionar'));

  if (!canCreateManualReservation) {
    return res.status(403).json({
      ok: false,
      error: 'No tienes permisos para crear citas manuales en agenda.',
    });
  }

  const canAssignReservationToWorker =
    isSuperadmin || Boolean(currentUser?.permissions?.includes('agenda_gestionar'));

  const dateIso = `${req.body?.dateIso ?? ''}`.trim();
  const time = `${req.body?.time ?? ''}`.trim();
  const durationMinutes = Number(req.body?.durationMinutes ?? NaN);
  const appointmentTypeName = `${req.body?.appointmentTypeName ?? ''}`.trim();
  const customerName = `${req.body?.customerName ?? ''}`.trim();
  const customerPhone = `${req.body?.customerPhone ?? ''}`.trim();
  const customerEmail = `${req.body?.customerEmail ?? ''}`.trim().toLowerCase();
  const createdByEmailRaw = `${req.body?.createdByEmail ?? ''}`.trim().toLowerCase();
  const requiresReservationSignal = Boolean(req.body?.requiresReservationSignal);
  const linkedClientId = `${req.body?.clientCardId ?? ''}`.trim();
  const additionalCommentsPlain = `${req.body?.additionalComments ?? ''}`.trim();

  if (
    !dateIso ||
    !time ||
    !Number.isFinite(durationMinutes) ||
    durationMinutes <= 0 ||
    !appointmentTypeName ||
    !customerName ||
    !customerPhone
  ) {
    return res.status(400).json({ ok: false, error: 'Faltan datos para crear la reserva.' });
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) {
    return res.status(400).json({ ok: false, error: 'Fecha inválida. Usa formato YYYY-MM-DD.' });
  }

  if (!/^\d{2}:\d{2}$/.test(time)) {
    return res.status(400).json({ ok: false, error: 'Hora inválida. Usa formato HH:mm.' });
  }

  if (customerEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(customerEmail)) {
    return res.status(400).json({ ok: false, error: 'Email de cliente inválido.' });
  }

  if (createdByEmailRaw && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(createdByEmailRaw)) {
    return res.status(400).json({ ok: false, error: 'Email de trabajadora inválido.' });
  }

  const createdByEmail =
    canAssignReservationToWorker && createdByEmailRaw ? createdByEmailRaw : session.email;

  const reservationMeta = sanitizeReservationMetaFromRequest(req.body?.reservationMeta, {
    appointmentTypeName,
    durationMinutes,
    requiresReservationSignal,
    linkedClientId: linkedClientId || undefined,
  });
  const reservationMetaSummary = getReservationMetaSummary(reservationMeta);
  const resolvedDurationMinutes = Math.max(
    30,
    reservationMetaSummary.durationMinutes || durationMinutes,
  );
  const resolvedAppointmentTypeName =
    reservationMetaSummary.appointmentTypeName || appointmentTypeName;
  const shouldRequireReservationSignal =
    requiresReservationSignal ||
    reservationMetaSummary.requiresReservationSignal ||
    requiresReservationSignalByName(resolvedAppointmentTypeName);
  const additionalComments = composeReservationCommentsWithMeta(additionalCommentsPlain, {
    ...reservationMeta,
    linkedClientId: linkedClientId || reservationMeta.linkedClientId,
  });

  if (linkedClientId && !clientCardsById.has(linkedClientId)) {
    return res.status(400).json({ ok: false, error: 'La clienta seleccionada no existe.' });
  }

  if (createdByEmail) {
    const assigneeUser = usersByEmail.get(createdByEmail);

    if (!isAssignableWorkerUser(assigneeUser)) {
      return res.status(400).json({
        ok: false,
        error: 'La trabajadora asignada no existe o no es válida.',
      });
    }
  }

  try {
    const created = await createReservationWithSlots(
      {
        dateIso,
        time,
        durationMinutes: resolvedDurationMinutes,
        customerEmail,
        customerName,
        customerPhone,
        appointmentTypeName: resolvedAppointmentTypeName,
        additionalComments,
        createdByEmail,
        requiresReservationSignal: shouldRequireReservationSignal,
        bookingSource: 'salon',
        bookedByEmail: session.email,
      },
      {
        allowAdminEarlyStart: true,
        allowClosedSchedule: isSuperadmin,
        maxConcurrentReservations: getMaxConcurrentReservationsForSlot(),
      },
    );

    if (!created.ok) {
      return res.status(409).json({
        ok: false,
        error: describeReservationCreateConflict(created.reason, {
          dateIso,
          time,
          durationMinutes: resolvedDurationMinutes,
          isSuperadmin,
        }),
      });
    }

    if (!shouldRequireReservationSignal) {
      await updateReservationAdminStatus(created.reservationId, 'accepted');
      await updateReservationClientConfirmationStatus(created.reservationId, 'confirmed', 'salon');
    }

    let emailSent = false;
    let emailError: string | undefined;

    try {
      const apiKey = process.env['RESEND_API_KEY'];

      if (!apiKey) {
        throw new Error('RESEND_API_KEY no configurada en el servidor.');
      }

      if (apiKey.includes('xxxxxxxx')) {
        throw new Error(
          'RESEND_API_KEY tiene un valor de ejemplo. Configura la key real de Resend.',
        );
      }

      const fromEmail = process.env['RESEND_FROM_EMAIL'] ?? 'onboarding@resend.dev';
      const isValidEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(fromEmail);

      if (fromEmail === 'reservas@tu-dominio.com') {
        throw new Error(
          'RESEND_FROM_EMAIL tiene un valor de ejemplo. Usa un remitente verificado en Resend.',
        );
      }

      if (!isValidEmail) {
        throw new Error(
          'RESEND_FROM_EMAIL no es válido. Debe ser un email real verificado en Resend.',
        );
      }

      if (customerEmail) {
        const provisionalHoldHours = shouldRequireReservationSignal
          ? getProvisionalReservationHoursByName(resolvedAppointmentTypeName) || 48
          : 0;

        const subject = `Confirmación de cita - ${resolvedAppointmentTypeName} (${dateIso} ${time})`;
        const html = buildReservationEmailHtml({
          customerName,
          appointmentTypeName: resolvedAppointmentTypeName,
          provisionalHoldHours,
          dateIso,
          time,
          establishmentAddress: 'C. de Castilla, 4, 28320 Pinto, Madrid',
          establishmentPhone: '919521611',
          bizumPhone: '614716238',
        });

        const resend = new Resend(apiKey);
        const customerEmailTarget = resolveEmailRecipient(customerEmail);
        const sendResult = await resend.emails.send({
          from: fromEmail,
          to: customerEmailTarget,
          subject,
          html,
        });

        if (sendResult.error) {
          throw new Error(sendResult.error.message || 'Resend rechazó el envío del email.');
        }

        emailSent = true;
      }
    } catch (sendEmailError) {
      emailError =
        sendEmailError instanceof Error
          ? sendEmailError.message
          : 'No se pudo enviar el email de confirmación.';
      console.error('Error enviando email en reserva creada desde agenda admin:', sendEmailError);
    }

    return res.status(200).json({
      ok: true,
      reservationId: created.reservationId,
      emailSent,
      ...(emailError ? { emailError } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'No se pudo crear la reserva.';

    if (message.includes('La hora seleccionada no es válida.')) {
      return res.status(400).json({
        ok: false,
        error: `La hora ${time} no es válida para el ${dateIso}: está fuera del horario de apertura de ese día. Cambia la hora o la fecha.`,
      });
    }

    console.error('Error creando reserva manual admin:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo crear la reserva.' });
  }
});

app.post('/api/admin/reservas/:id/senal', async (req, res) => {
  seedAuthUsers();
  const session = getAuthSession(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const reservationId = `${req.params['id'] ?? ''}`.trim();
  const paymentMethod = `${req.body?.paymentMethod ?? ''}`.trim() as
    | 'efectivo'
    | 'tarjeta'
    | 'bizum'
    | 'bono';
  const amount = Number(req.body?.amount ?? 20);
  const giftVoucherPaymentRaw =
    req.body?.giftVoucherPayment && typeof req.body.giftVoucherPayment === 'object'
      ? (req.body.giftVoucherPayment as { voucherId?: unknown; amountEuro?: unknown })
      : null;
  const giftVoucherId = `${giftVoucherPaymentRaw?.voucherId ?? ''}`.trim();
  const giftVoucherAmountRaw = Number(giftVoucherPaymentRaw?.amountEuro ?? 0);
  const giftVoucherAmountEuro = Number.isFinite(giftVoucherAmountRaw)
    ? Number(giftVoucherAmountRaw.toFixed(2))
    : -1;
  const cashAmountEuro = Number(Math.max(0, amount - giftVoucherAmountEuro).toFixed(2));

  if (!reservationId) {
    return res.status(400).json({ ok: false, error: 'ID de reserva inválido.' });
  }

  if (
    !Number.isFinite(giftVoucherAmountEuro) ||
    giftVoucherAmountEuro < 0 ||
    (giftVoucherAmountEuro > 0 && !giftVoucherId)
  ) {
    return res.status(400).json({ ok: false, error: 'Importe de bono inválido.' });
  }

  if (
    cashAmountEuro > 0 &&
    !['efectivo', 'tarjeta', 'bizum'].includes(paymentMethod)
  ) {
    return res
      .status(400)
      .json({ ok: false, error: 'Selecciona cómo cobrar la diferencia de la señal.' });
  }

  if (cashAmountEuro === 0 && giftVoucherAmountEuro > 0 && paymentMethod !== 'bono') {
    return res.status(400).json({ ok: false, error: 'La señal está cubierta por bono.' });
  }

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ ok: false, error: 'Importe de señal inválido.' });
  }

  const reservations = await listReservationsForAdmin();
  const reservation = reservations.find((r) => r.id === reservationId);

  if (!reservation) {
    return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
  }

  if (giftVoucherAmountEuro > amount + 0.001) {
    return res.status(400).json({ ok: false, error: 'El bono no puede superar el importe de la señal.' });
  }

  const signalMeta = parseReservationMetaFromComments(reservation.additionalComments).meta;
  const normalizePhone = (value: string): string => `${value}`.replace(/\D/g, '');
  const reservationEmail = `${reservation.customerEmail ?? ''}`.trim().toLowerCase();
  const reservationPhone = normalizePhone(reservation.customerPhone ?? '');
  const voucherClient = signalMeta?.linkedClientId
    ? (clientCardsById.get(signalMeta.linkedClientId) ?? null)
    : (Array.from(clientCardsById.values()).find((card) => {
        const cardEmail = `${card.email ?? ''}`.trim().toLowerCase();
        const cardPhone = normalizePhone(card.phone ?? '');
        return (
          (reservationEmail && cardEmail === reservationEmail) ||
          (reservationPhone && cardPhone === reservationPhone)
        );
      }) ?? null);

  if (giftVoucherAmountEuro > 0 && !voucherClient) {
    return res.status(409).json({ ok: false, error: 'La clienta no tiene una ficha vinculada para usar bonos.' });
  }

  let redeemedVoucher: { clientId: string; voucherId: string; amountEuro: number } | null = null;
  if (giftVoucherAmountEuro > 0 && voucherClient) {
    const redemption = await redeemClientGiftVoucher(
      voucherClient.id,
      giftVoucherId,
      giftVoucherAmountEuro,
      `Señal de cita ${reservation.appointmentTypeName} (${reservation.dateIso} ${reservation.startTime})`,
      session.email,
      reservationId,
    );
    if (!redemption.ok) {
      const error = redemption.reason === 'insufficient'
        ? `Saldo insuficiente en el bono: ${(redemption.balanceEuro ?? 0).toFixed(2)} €.`
        : 'El bono seleccionado no está disponible en la ficha de esta clienta.';
      return res.status(409).json({ ok: false, error });
    }
    redeemedVoucher = {
      clientId: voucherClient.id,
      voucherId: giftVoucherId,
      amountEuro: giftVoucherAmountEuro,
    };
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  const signalRegistered = await registerReservationSignalPayment(reservationId, {
    amountEuro: Number(amount.toFixed(2)),
    paymentMethod: cashAmountEuro > 0 ? paymentMethod as 'efectivo' | 'tarjeta' | 'bizum' : 'bono',
    receivedAtIso: new Date().toISOString(),
    registeredByEmail: session.email,
  });

  if (!signalRegistered.ok) {
    if (redeemedVoucher && voucherClient) {
      await refundClientGiftVoucherRedemption(
        voucherClient.id,
        redeemedVoucher.voucherId,
        redeemedVoucher.amountEuro,
        'Señal de reserva no registrada',
        session.email,
        reservationId,
      );
    }
    if (signalRegistered.reason === 'not-found') {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    return res.status(200).json({
      ok: true,
      alreadyRecorded: true,
    });
  }

  const signalReservationMeta = signalMeta;
  const signalLineItems = signalReservationMeta
    ? [
        ...signalReservationMeta.services.map((item) => ({
          kind: 'service' as const,
          name: item.name,
          quantity: item.quantity,
          unitPriceEuro: item.unitPriceEuro,
          amount: Number((item.unitPriceEuro * item.quantity).toFixed(2)),
        })),
        ...signalReservationMeta.stock.map((item) => ({
          kind: 'stock' as const,
          name: item.productName,
          quantity: item.quantity,
          unitPriceEuro: item.unitPriceEuro,
          amount: Number((item.unitPriceEuro * item.quantity).toFixed(2)),
        })),
      ]
    : [
        {
          kind: 'service' as const,
          name: reservation.appointmentTypeName,
          quantity: 1,
          unitPriceEuro: getPackPriceByName(reservation.appointmentTypeName),
          amount: getPackPriceByName(reservation.appointmentTypeName),
        },
      ];
  const concept = `Señal cita: ${reservation.customerName} · ${reservation.appointmentTypeName} · ${reservation.dateIso} ${reservation.startTime}`;

  addPaymentToDailySummary(todayIso, cashAmountEuro > 0 ? paymentMethod as 'efectivo' | 'tarjeta' | 'bizum' : 'efectivo', cashAmountEuro, {
    operationType: 'reservation_payment',
    concept: redeemedVoucher
      ? `${concept} · Bono regalo aplicado: ${redeemedVoucher.amountEuro.toFixed(2)} €`
      : concept,
    performedByEmail: session.email ?? '',
    paymentType: 'signal',
    clientCardId: signalReservationMeta?.linkedClientId,
    clientName: reservation.customerName,
    reservationId,
    reservationDateIso: reservation.dateIso,
    reservationStartTime: reservation.startTime,
    appointmentTypeName: reservation.appointmentTypeName,
    lineItems: signalLineItems,
    voucherAmountEuro: giftVoucherAmountEuro,
    totalCoveredAmountEuro: amount,
    voucherPayments: redeemedVoucher && voucherClient
      ? [{ voucherId: redeemedVoucher.voucherId, amountEuro: redeemedVoucher.amountEuro, clientName: voucherClient.fullName }]
      : undefined,
    paymentBreakdown: cashAmountEuro > 0
      ? [{ method: paymentMethod as 'efectivo' | 'tarjeta' | 'bizum', amount: cashAmountEuro }]
      : [],
  });

  return res.status(200).json({ ok: true });
});

app.patch('/api/admin/reservas/:id/status', async (req, res) => {
  const session = getAuthSession(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const currentUser = session.email ? usersByEmail.get(session.email) : null;
  const canManageReservations =
    session.role === 'superadmin' ||
    Boolean(currentUser?.permissions?.includes('reservas_gestionar'));

  if (!canManageReservations) {
    return res
      .status(403)
      .json({ ok: false, error: 'No tienes permisos para confirmar o cancelar reservas.' });
  }

  const reservationId = `${req.params['id'] ?? ''}`;
  const status = `${req.body?.status ?? ''}` as AdminReservationStatus;
  const requestedAssigneeEmail = normalizeWorkerEmail(req.body?.assigneeEmail);
  const validStatuses: AdminReservationStatus[] = ['accepted', 'rejected'];

  if (!reservationId || !validStatuses.includes(status)) {
    return res.status(400).json({
      ok: false,
      error: 'Parámetros inválidos. Estado permitido: accepted o rejected.',
    });
  }

  try {
    const reservations = await listReservationsForAdmin();
    const reservation = reservations.find((item) => item.id === reservationId);

    if (!reservation) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    const maxConcurrentReservations = getMaxConcurrentReservationsForSlot();
    const currentAssigneeEmail = normalizeWorkerEmail(reservation.createdByEmail);
    const targetAssigneeEmail = requestedAssigneeEmail || currentAssigneeEmail;

    if (status === 'accepted' && !targetAssigneeEmail) {
      return res.status(409).json({
        ok: false,
        error: 'Antes de confirmar, debes asignar esta cita a una trabajadora.',
      });
    }

    if (status === 'accepted' && targetAssigneeEmail) {
      const assigneeUser = usersByEmail.get(targetAssigneeEmail);

      if (!isAssignableWorkerUser(assigneeUser)) {
        return res.status(400).json({
          ok: false,
          error: 'La trabajadora asignada no existe o no tiene rol válido.',
        });
      }

      const assigningAnotherWorker =
        Boolean(requestedAssigneeEmail) &&
        requestedAssigneeEmail !== normalizeWorkerEmail(session.email);

      const canAssignToOthers = false;

      if (assigningAnotherWorker && !canAssignToOthers) {
        return res.status(403).json({
          ok: false,
          error: 'No tienes permisos para asignar citas a otras trabajadoras.',
        });
      }
    }

    const updated = await updateReservationAdminStatus(reservationId, status, {
      maxConcurrentReservations,
      assigneeEmail: status === 'accepted' ? targetAssigneeEmail : undefined,
    });

    if (!updated.ok) {
      if (updated.reason === 'slot-conflict') {
        return res.status(409).json({
          ok: false,
          error: 'Ese hueco ya ha sido ocupado por otra reserva.',
        });
      }

      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    // Sin notificación interna: la acción la ejecuta el propio equipo del salón.
    if (status === 'accepted') {
      if (reservation.clientConfirmationStatus !== 'confirmed') {
        await updateReservationClientConfirmationStatus(reservationId, 'confirmed', 'salon');
      }

      await notifyAcceptedReservation({
        customerEmail: reservation.customerEmail,
        customerName: reservation.customerName,
        customerPhone: reservation.customerPhone,
        appointmentTypeName: reservation.appointmentTypeName,
        dateIso: reservation.dateIso,
        startTime: reservation.startTime,
      });
    } else if (status === 'rejected') {
      await refundReservationGiftVoucherRedemptions(reservation, session.email ?? '', 'cancelada').catch(
        (refundError: unknown) => {
          console.error('No se pudo reintegrar el bono de la cita cancelada:', refundError);
        },
      );

      await notifyRejectedReservation({
        customerEmail: reservation.customerEmail,
        customerName: reservation.customerName,
        appointmentTypeName: reservation.appointmentTypeName,
        dateIso: reservation.dateIso,
        startTime: reservation.startTime,
      });

      await notifyFreedAvailability({
        dateIso: reservation.dateIso,
        startTime: reservation.startTime,
        endTime: reservation.endTime,
        appointmentTypeName: reservation.appointmentTypeName,
      });
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error actualizando estado de reserva:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo actualizar el estado.' });
  }
});

app.delete('/api/admin/reservas/:id', async (req, res) => {
  const session = getAuthSession(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const currentUser = session.email ? usersByEmail.get(session.email) : null;
  const canDeleteReservations =
    session.role === 'superadmin' ||
    Boolean(currentUser?.permissions?.includes('reservas_borrar'));

  if (!canDeleteReservations) {
    return res.status(403).json({ ok: false, error: 'No tienes permisos para borrar reservas.' });
  }

  const reservationId = `${req.params['id'] ?? ''}`;

  if (!reservationId) {
    return res.status(400).json({ ok: false, error: 'ID de reserva inválido.' });
  }

  try {
    const reservations = await listReservationsForAdmin();
    const reservation = reservations.find((item) => item.id === reservationId);

    if (!reservation) {
      return res.status(404).json({ ok: false, error: 'Reserva no encontrada.' });
    }

    await deleteReservationById(reservationId);

    await refundReservationGiftVoucherRedemptions(reservation, session.email ?? '', 'eliminada').catch(
      (refundError: unknown) => {
        console.error('No se pudo reintegrar el bono de la cita eliminada:', refundError);
      },
    );

    await notifyFreedAvailability({
      dateIso: reservation.dateIso,
      startTime: reservation.startTime,
      endTime: reservation.endTime,
      appointmentTypeName: reservation.appointmentTypeName,
    });

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error eliminando reserva:', error);
    return res.status(500).json({ ok: false, error: 'No se pudo eliminar la reserva.' });
  }
});

app.post('/api/admin/logout', (_req, res) => {
  res.setHeader('Set-Cookie', clearAuthCookies());

  return res.status(200).json({ ok: true });
});

app.get('/api/reservas/disponibilidad', async (req, res) => {
  const dateIso = `${req.query['dateIso'] ?? ''}`;
  const durationMinutes = Number(req.query['durationMinutes']);
  const session = getAuthSession(req.headers.cookie);
  const soloAdmin =
    `${req.query['soloAdmin'] ?? ''}`.trim().toLowerCase() === 'true' && session.isAdmin;

  if (!dateIso || Number.isNaN(durationMinutes)) {
    return res.status(400).json({
      ok: false,
      error: 'Parámetros inválidos para disponibilidad.',
    });
  }

  try {
    const slots = await getAvailableSlotsForDate(
      dateIso,
      durationMinutes,
      soloAdmin ? 1 : getMaxConcurrentPublicReservationsForSlot(),
      soloAdmin ? adminOwnerEmail : undefined,
      soloAdmin,
      soloAdmin ? [] : listPublicBookingExcludedWorkerEmails(),
    );
    const blockedSlots = await getManuallyBlockedSlotsForDate(dateIso);

    return res.status(200).json({
      ok: true,
      slots,
      blockedSlots,
    });
  } catch (error) {
    console.error('Error consultando disponibilidad:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo consultar la disponibilidad.',
    });
  }
});

app.get('/api/reservas/confirmacion', async (req, res) => {
  const token = `${req.query['token'] ?? ''}`.trim();
  const parsed = verifyReservationConfirmationToken(token);

  if (!parsed) {
    return res
      .status(400)
      .send(
        buildReservationDecisionResultHtml(
          'Enlace no válido',
          'El enlace de confirmación ha caducado o no es correcto. Si lo necesitas, contacta con el salón.',
          'danger',
        ),
      );
  }

  try {
    const reservation = await getReservationByIdForAdmin(parsed.reservationId);

    if (!reservation) {
      return res
        .status(404)
        .send(
          buildReservationDecisionResultHtml(
            'Cita no disponible',
            'Esta cita ya no está en agenda o ya fue gestionada previamente.',
            'neutral',
          ),
        );
    }

    if (parsed.action === 'confirm') {
      if (reservation.adminStatus === 'rejected') {
        return res
          .status(409)
          .send(
            buildReservationDecisionResultHtml(
              'Cita no confirmable',
              'Esta cita fue rechazada anteriormente y ya no está disponible.',
              'danger',
            ),
          );
      }

      if (reservation.clientConfirmationStatus === 'confirmed') {
        return res
          .status(200)
          .send(
            buildReservationDecisionResultHtml(
              'Cita ya confirmada',
              'Tu cita ya estaba confirmada. Te esperamos en Arena Hair Studio.',
              'success',
            ),
          );
      }

      const updated = await updateReservationClientConfirmationStatus(
        reservation.id,
        'confirmed',
        'online',
      );

      if (!updated.ok) {
        return res
          .status(404)
          .send(
            buildReservationDecisionResultHtml(
              'Cita no disponible',
              'No se ha podido confirmar porque la cita ya no existe en agenda.',
              'danger',
            ),
          );
      }

      void createOnlineReservationNotification({
        type: 'reserva_confirmada',
        title: `Cita confirmada online: ${reservation.appointmentTypeName}`,
        message: `${reservation.customerName} ha confirmado online su cita del ${reservation.dateIso} a las ${reservation.startTime}`,
        relatedId: reservation.id,
      });

      void notifyAdminReservationConfirmation({
        customerName: reservation.customerName,
        customerPhone: reservation.customerPhone,
        appointmentTypeName: reservation.appointmentTypeName,
        dateIso: reservation.dateIso,
        time: reservation.startTime,
      });

      return res
        .status(200)
        .send(
          buildReservationDecisionResultHtml(
            'Cita confirmada',
            'Tu cita ha quedado confirmada correctamente. Gracias por confirmarla.',
            'success',
          ),
        );
    }

    void createOnlineReservationNotification({
      type: 'cancelacion_reserva',
      title: `Solicitud de cancelación online: ${reservation.appointmentTypeName}`,
      message: `${reservation.customerName} (${reservation.customerPhone}) pide cancelar su cita del ${reservation.dateIso} a las ${reservation.startTime}`,
      relatedId: reservation.id,
    }).then((isNewRequest) => {
      if (isNewRequest) {
        void notifyAdminReservationCancellation({
          customerName: reservation.customerName,
          customerPhone: reservation.customerPhone,
          appointmentTypeName: reservation.appointmentTypeName,
          dateIso: reservation.dateIso,
          time: reservation.startTime,
        });
      }
    });

    return res
      .status(200)
      .send(
        buildReservationDecisionResultHtml(
          'Solicitud recibida',
          'La cancelación debe gestionarla el equipo del salón. Tu cita no se ha eliminado de la agenda.',
          'neutral',
        ),
      );
  } catch (error) {
    console.error('Error procesando confirmación/rechazo de cita:', error);
    return res
      .status(500)
      .send(
        buildReservationDecisionResultHtml(
          'No se pudo procesar',
          'Ha ocurrido un error al procesar la acción. Inténtalo de nuevo o contacta con el salón.',
          'danger',
        ),
      );
  }
});

app.post('/api/reservas/email', async (req, res) => {
  const apiKey = process.env['RESEND_API_KEY'];
  const fromEmail = process.env['RESEND_FROM_EMAIL'] ?? 'onboarding@resend.dev';
  const isValidEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(fromEmail);

  // Si Resend no está configurado (p. ej. en local) la reserva se crea igual y solo se omite el email.
  let emailConfigError: string | null = null;

  if (!apiKey) {
    emailConfigError = 'RESEND_API_KEY no configurada en el servidor.';
  } else if (apiKey.includes('xxxxxxxx')) {
    emailConfigError = 'RESEND_API_KEY tiene un valor de ejemplo. Configura la key real de Resend.';
  } else if (fromEmail === 'reservas@tu-dominio.com') {
    emailConfigError =
      'RESEND_FROM_EMAIL tiene un valor de ejemplo. Usa un remitente verificado en Resend.';
  } else if (!isValidEmail) {
    emailConfigError =
      'RESEND_FROM_EMAIL no es válido. Debe ser un email real verificado en Resend (por ejemplo, reservas@tu-dominio.com).';
  }

  if (emailConfigError) {
    console.warn(`[reservas/email] ${emailConfigError} Se creará la reserva sin enviar emails.`);
  }

  const {
    customerEmail,
    customerName,
    customerPhone,
    appointmentTypeName,
    requiresReservationSignal,
    dateIso,
    time,
    durationMinutes,
    establishmentAddress,
    establishmentPhone,
    observaciones,
    promoCode,
  } = req.body ?? {};

  if (
    !customerEmail ||
    !customerName ||
    !customerPhone ||
    !appointmentTypeName ||
    !dateIso ||
    !time ||
    !durationMinutes
  ) {
    return res.status(400).json({
      ok: false,
      error: 'Faltan datos obligatorios para enviar el email.',
    });
  }

  let reservationId = '';
  const shouldRequireReservationSignal =
    Boolean(requiresReservationSignal) ||
    requiresReservationSignalByName(`${appointmentTypeName ?? ''}`);
  const provisionalHoldHours = shouldRequireReservationSignal
    ? getProvisionalReservationHoursByName(`${appointmentTypeName ?? ''}`) || 48
    : 0;
  let reservationDiscount: DiscountMetadata | null = null;
  if (promoCode) {
    const originalAmountEuro = getPackPriceByName(`${appointmentTypeName}`) ||
      getServicePriceByName(`${appointmentTypeName}`, false);
    const promoResult = await validatePromoCode(promoCode, originalAmountEuro);
    if (!promoResult.ok) return res.status(400).json(promoResult);
    reservationDiscount = promoResult.discount;
  }

  try {
    const reservationComments = reservationDiscount
      ? composeReservationCommentsWithMeta(typeof observaciones === 'string' ? observaciones : '', {
          ...buildDefaultReservationMeta({
            appointmentTypeName,
            durationMinutes: Number(durationMinutes),
            requiresReservationSignal: shouldRequireReservationSignal,
          }),
          discount: reservationDiscount,
        })
      : (typeof observaciones === 'string' ? observaciones : undefined);
    const publicWorkerEmail = await findPublicBookingWorkerForSlot(
        `${dateIso}`,
        `${time}`,
        Number(durationMinutes),
    );

    if (!publicWorkerEmail) {
        return res.status(409).json({
          ok: false,
          error: 'Esa hora ya no está disponible. Elige otra.',
        });
    }

    const created = await createReservationWithSlots(
      {
        dateIso,
        time,
        durationMinutes: Number(durationMinutes),
        customerEmail,
        customerName,
        customerPhone,
        appointmentTypeName,
        additionalComments: reservationComments,
        discount: reservationDiscount,
        requiresReservationSignal: shouldRequireReservationSignal,
        bookingSource: 'online',
        createdByEmail: publicWorkerEmail,
        bookedByEmail: null,
      },
      {
        maxConcurrentReservations: getMaxConcurrentPublicReservationsForSlot(),
        excludedWorkerEmails: listPublicBookingExcludedWorkerEmails(),
      },
    );

    if (!created.ok) {
      return res.status(409).json({
        ok: false,
        error: 'Esa hora ya no está disponible. Elige otra.',
      });
    }

    reservationId = created.reservationId;
    if (reservationDiscount) {
      const promo = promoCodesByCode.get(reservationDiscount.code ?? '');
      if (promo) {
        promo.usageCount += 1;
        promo.updatedAtIso = new Date().toISOString();
        await persistPromoCodes();
      }
    }

    // Crear notificación para el admin
    const notificationMessage = `Nueva reserva de ${customerName} (${customerPhone}) para ${appointmentTypeName} el ${dateIso} a las ${time}`;
    const notificationActionUrl = `/admin/reservas?id=${reservationId}`;

    try {
      await createNotificationAndBroadcast({
        type: 'nueva_reserva',
        title: `Nueva reserva: ${appointmentTypeName}`,
        message: notificationMessage,
        relatedId: reservationId,
        actionUrl: notificationActionUrl,
      });
    } catch (notifError) {
      console.error('Error creating notification:', notifError);
      // No lanzar error si falla la notificación
    }

    void notifyAdminNewReservation({
      customerName,
      customerPhone,
      appointmentTypeName,
      dateIso,
      time,
    });

    if (emailConfigError || !apiKey) {
      return res.status(200).json({ ok: true, emailSent: false, emailError: emailConfigError, discount: reservationDiscount });
    }

    const subject = `Confirmación de cita - ${appointmentTypeName} (${dateIso} ${time})`;
    const html = buildReservationEmailHtml({
      customerName,
      appointmentTypeName,
      provisionalHoldHours,
      dateIso,
      time,
      establishmentAddress,
      establishmentPhone,
      bizumPhone: '614716238',
      observaciones: typeof observaciones === 'string' ? observaciones : undefined,
    });

    const resend = new Resend(apiKey);
    const customerEmailTarget = resolveEmailRecipient(customerEmail);
    const sendResult = await resend.emails.send({
      from: fromEmail,
      to: customerEmailTarget,
      subject,
      html,
    });

    if (sendResult.error) {
      throw new Error(sendResult.error.message || 'Resend rechazó el envío del email.');
    }

    // Buscar alertas para este slot y notificar a clientes
    try {
      const alerts = await getAlertsForSlot(dateIso, time);
      const resend = new Resend(apiKey);

      for (const alert of alerts) {
        // Marcar la alerta como completada
        await updateAlertStatus(alert.id, 'completed');

        // Enviar email al cliente que solicitó la alerta
        const alertHtml = buildAlertCoveredEmailHtml({
          customerName: 'Cliente',
          appointmentTypeName: alert.appointmentTypeName,
          dateIso: alert.dateIso,
          startTime: alert.startTime,
        });

        const emailTarget = resolveEmailRecipient(alert.clientEmail);

        await resend.emails.send({
          from: fromEmail,
          to: emailTarget,
          subject: `Notificación: Hueco completado - ${alert.appointmentTypeName} (${dateIso} ${time})`,
          html: alertHtml,
        });
      }
    } catch (alertError) {
      // No lanzar error si algo falla con las alertas, solo loguear
      console.error('Error procesando alertas:', alertError);
    }

    return res.status(200).json({ ok: true, emailSent: true, discount: reservationDiscount });
  } catch (error) {
    if (reservationId) {
      await deleteReservationById(reservationId);
    }

    console.error('Error enviando email con Resend:', error);
    const errorMessage =
      error instanceof Error ? error.message : 'No se pudo enviar el email con Resend.';

    return res.status(500).json({
      ok: false,
      error: errorMessage,
    });
  }
});

app.post('/api/reservas/lista-espera', async (req, res) => {
  const {
    customerEmail,
    customerName,
    customerPhone,
    appointmentTypeName,
    dateIso,
    time,
    durationMinutes,
    observaciones,
  } = req.body ?? {};

  if (
    !customerEmail ||
    !customerName ||
    !customerPhone ||
    !appointmentTypeName ||
    !dateIso ||
    !time ||
    !durationMinutes
  ) {
    return res.status(400).json({
      ok: false,
      error: 'Faltan datos obligatorios para apuntarte a la lista de espera.',
    });
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(`${dateIso}`)) {
    return res.status(400).json({ ok: false, error: 'Fecha inválida.' });
  }

  if (!/^\d{2}:\d{2}$/.test(`${time}`)) {
    return res.status(400).json({ ok: false, error: 'Hora inválida.' });
  }

  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(`${customerEmail}`)) {
    return res.status(400).json({ ok: false, error: 'Email de cliente inválido.' });
  }

  try {
    const created = await createWaitlistReservation({
      dateIso: `${dateIso}`,
      time: `${time}`,
      durationMinutes: Number(durationMinutes),
      customerEmail: `${customerEmail}`.trim().toLowerCase(),
      customerName: `${customerName}`.trim(),
      customerPhone: `${customerPhone}`.trim(),
      appointmentTypeName: `${appointmentTypeName}`.trim(),
      additionalComments: typeof observaciones === 'string' ? observaciones : undefined,
    });

    if (!created.ok) {
      return res.status(400).json({
        ok: false,
        error: 'No se pudo registrar la solicitud de lista de espera.',
      });
    }

    try {
      await createNotificationAndBroadcast({
        type: 'otra',
        title: `Lista de espera: ${appointmentTypeName}`,
        message: `${customerName} (${customerPhone}) quiere ${appointmentTypeName} el ${dateIso} a las ${time}`,
        relatedId: created.reservationId,
        actionUrl: `/admin/reservas?id=${created.reservationId}`,
      });
    } catch (notifError) {
      console.error('Error creando notificación de lista de espera:', notifError);
    }

    void notifyAdminWaitlistSignup({
      customerName: `${customerName}`.trim(),
      customerPhone: `${customerPhone}`.trim(),
      customerEmail: `${customerEmail}`.trim().toLowerCase(),
      appointmentTypeName: `${appointmentTypeName}`.trim(),
      dateIso: `${dateIso}`,
      time: `${time}`,
    });

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error creando reserva en lista de espera:', error);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo registrar la solicitud de lista de espera.',
    });
  }
});

app.use(
  express.static(browserDistFolder, {
    maxAge: '1y',
    index: false,
    redirect: false,
  }),
);

// ============================================================================
// API Endpoints: Notificaciones (Solo para admin/superadmin)
// Deben registrarse antes del catch-all de Angular.
// ============================================================================

/**
 * GET /api/notifications - Obtiene todas las notificaciones
 */
app.get('/api/notifications', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  try {
    const notifications = await getAllNotifications();
    return res.status(200).json({ ok: true, notifications });
  } catch (error) {
    console.error('Error fetching notifications:', error);
    return res.status(500).json({ ok: false, error: 'Error al obtener notificaciones.' });
  }
});

/**
 * GET /api/notifications/stream - SSE para refrescar el badge de notificaciones
 */
app.get('/api/notifications/stream', (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write(`retry: 10000\n\n`);

  notificationStreamClients.add(res);

  req.on('close', () => {
    notificationStreamClients.delete(res);
  });

  return;
});

/**
 * POST /api/notifications - Crea una nueva notificación
 */
app.post('/api/notifications', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const { type, title, message, relatedId, actionUrl } = req.body ?? {};

  if (!type || !title || !message) {
    return res.status(400).json({ ok: false, error: 'Faltan datos obligatorios.' });
  }

  try {
    const notification = await createNotificationAndBroadcast({
      type,
      title,
      message,
      relatedId,
      actionUrl,
    });
    return res.status(201).json({ ok: true, notification });
  } catch (error) {
    console.error('Error creating notification:', error);
    return res.status(500).json({ ok: false, error: 'Error al crear notificación.' });
  }
});

/**
 * PATCH /api/notifications/:id/read - Marca una notificación como leída
 */
app.patch('/api/notifications/:id/read', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const notificationId = req.params['id'] ?? '';

  if (!notificationId) {
    return res.status(400).json({ ok: false, error: 'ID de notificación inválido.' });
  }

  try {
    await markNotificationAsRead(notificationId);
    broadcastNotificationsRefresh();
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error marking notification as read:', error);
    return res.status(500).json({ ok: false, error: 'Error al marcar como leído.' });
  }
});

/**
 * PATCH /api/notifications/read-all - Marca todas las notificaciones como leídas
 */
app.patch('/api/notifications/read-all', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  try {
    await markAllNotificationsAsRead();
    broadcastNotificationsRefresh();
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error marking all notifications as read:', error);
    return res.status(500).json({ ok: false, error: 'Error al marcar como leído.' });
  }
});

/**
 * DELETE /api/notifications/:id - Elimina una notificación
 */
app.delete('/api/notifications/:id', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  const notificationId = req.params['id'] ?? '';

  if (!notificationId) {
    return res.status(400).json({ ok: false, error: 'ID de notificación inválido.' });
  }

  try {
    await deleteNotification(notificationId);
    broadcastNotificationsRefresh();
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error deleting notification:', error);
    return res.status(500).json({ ok: false, error: 'Error al eliminar notificación.' });
  }
});

/**
 * DELETE /api/notifications/clear-read - Elimina todas las notificaciones leídas
 */
app.delete('/api/notifications/clear-read', async (req, res) => {
  const session = isAdminRequest(req.headers.cookie);

  if (!session.isAdmin) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }

  try {
    await clearReadNotifications();
    broadcastNotificationsRefresh();
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Error clearing read notifications:', error);
    return res.status(500).json({ ok: false, error: 'Error al eliminar notificaciones leídas.' });
  }
});

app.use((req, res, next) => {
  angularApp
    .handle(req)
    .then((response) => (response ? writeResponseToNodeResponse(response, res) : next()))
    .catch(next);
});

const initializeFromDb = async (): Promise<void> => {
  let dbUsersCount = 0;
  let dbCardsCount = 0;
  let dbStockProductsCount = 0;
  let dbCierresCount = 0;
  let dbDailyPaymentsCount = 0;

  console.log(`[persistencia] objetivo_db=${getDatabaseTargetLabel()}`);

  try {
    const integrationsPool = getDatabasePoolForIntegrations();
    if (integrationsPool) {
      setNotificationsPool(integrationsPool);
      await initializeNotificationsSchema(integrationsPool);
      notificationsDegradedMode = false;
    } else {
      notificationsDegradedMode = true;
      console.warn('Sistema de notificaciones sin pool de DB. Modo degradado activo.');
    }
  } catch (error) {
    console.error('Error inicializando notificaciones sobre PostgreSQL:', error);
    notificationsDegradedMode = true;
    console.warn(
      'Continuando en modo degradado: sistema de notificaciones no disponible temporalmente.',
    );
  }

  try {
    const [dbUsers, dbCards, dbStockProducts, dbCierres, dbDailyPayments] = await Promise.all([
      loadAllUsersFromDb(),
      loadAllClientCardsFromDb(),
      loadAllStockProductsFromDb(),
      loadAllCierresFromDb(),
      loadAllDailyPaymentsFromDb(),
    ]);

    dbUsersCount = dbUsers.length;
    dbCardsCount = dbCards.length;
    dbStockProductsCount = dbStockProducts.length;
    dbCierresCount = dbCierres.length;
    dbDailyPaymentsCount = dbDailyPayments.length;

    for (const dbUser of dbUsers) {
      const user: AppUser = {
        id: dbUser.id,
        email: dbUser.email,
        username: dbUser.username,
        usernameLower: dbUser.usernameLower,
        passwordHash: dbUser.passwordHash,
        role: dbUser.role as AppUserRole,
        createdAtIso: dbUser.createdAtIso,
        tracking: normalizeTrackingInfo(dbUser.tracking as EmployeeTrackingInfo | undefined),
        permissions: normalizeEmployeePermissions(dbUser.permissions),
      };
      usersByEmail.set(user.email, user);
      usersByUsername.set(user.usernameLower, user);
    }

    for (const dbCard of dbCards) {
      const card: ClientCardItem = {
        id: dbCard.id,
        fullName: dbCard.fullName,
        email: dbCard.email,
        phone: dbCard.phone,
        birthDateIso: dbCard.birthDateIso,
        notes: dbCard.notes,
        createdAtIso: dbCard.createdAtIso,
        createdByEmail: dbCard.createdByEmail,
        treatments: (dbCard.treatments as ClientTreatmentItem[]) ?? [],
        giftVouchers: (dbCard.giftVouchers as ClientGiftVoucherItem[]) ?? [],
        appointmentNotes: (dbCard.appointmentNotes as ClientAppointmentNoteItem[]) ?? [],
        passwordHash: dbCard.passwordHash,
        hasAviso: dbCard.hasAviso,
      };
      clientCardsById.set(card.id, normalizeClientCard(card));
    }

    for (const dbProduct of dbStockProducts) {
      const product: StockProductItem = {
        id: dbProduct.id,
        productName: dbProduct.productName,
        brand: dbProduct.brand,
        quantity: dbProduct.quantity,
        price: dbProduct.price,
        color: dbProduct.color,
        isSellable: dbProduct.isSellable,
        createdAtIso: dbProduct.createdAtIso,
        createdByEmail: dbProduct.createdByEmail,
      };
      stockProductsById.set(product.id, normalizeStockProduct(product));
    }

    for (const dbCierre of dbCierres) {
      const cierre: CierreCajaItem = {
        id: dbCierre.id,
        fechaIso: dbCierre.fechaIso,
        efectivo: dbCierre.efectivo,
        tarjeta: dbCierre.tarjeta,
        bizum: dbCierre.bizum,
        total: dbCierre.total,
        notas: dbCierre.notas,
        registradoPorEmail: dbCierre.registradoPorEmail,
        createdAtIso: dbCierre.createdAtIso,
        enviadoAlServicioFiscal: dbCierre.enviadoAlServicioFiscal,
        idServicioFiscal: dbCierre.idServicioFiscal,
        operationDetails: normalizePaymentOperationDetails(dbCierre.operationDetails),
      };
      cierreCajaById.set(cierre.id, normalizeCierre(cierre));
    }

    for (const dbDailyPayment of dbDailyPayments) {
      const summary: DailyPaymentSummaryItem = {
        dateIso: dbDailyPayment.dateIso,
        efectivo: dbDailyPayment.efectivo,
        tarjeta: dbDailyPayment.tarjeta,
        bizum: dbDailyPayment.bizum,
        total: dbDailyPayment.total,
        updatedAtIso: dbDailyPayment.updatedAtIso,
        operationDetails: normalizePaymentOperationDetails(dbDailyPayment.operationDetails),
      };
      dailyPaymentsByDateIso.set(summary.dateIso, normalizeDailyPaymentSummary(summary));
    }

    if (
      dbUsers.length > 0 ||
      dbCards.length > 0 ||
      dbStockProducts.length > 0 ||
      dbCierres.length > 0 ||
      dbDailyPayments.length > 0
    ) {
      console.log(
        `DB: ${dbUsers.length} usuario(s), ${dbCards.length} ficha(s), ${dbStockProducts.length} producto(s), ${dbCierres.length} cierre(s) y ${dbDailyPayments.length} acumulado(s) diarios cargados.`,
      );
    }
  } catch (error) {
    console.warn('No se pudo cargar datos desde DB en arranque. Modo memoria activo.', error);
  }

  const diskUsers = await loadUsersFromDisk();
  const diskCards = await loadClientCardsFromDisk();
  const diskStockProducts = await loadStockProductsFromDisk();
  const diskStockMovements = await loadStockMovementsFromDisk();
  const diskStockSales = await loadStockSalesFromDisk();
  const diskCierres = await loadCierreCajaFromDisk();
  const diskDailyPayments = await loadDailyPaymentsFromDisk();

  for (const user of diskUsers) {
    if (!usersByEmail.has(user.email)) {
      usersByEmail.set(user.email, user);
      usersByUsername.set(user.usernameLower, user);
    }
  }

  for (const card of diskCards) {
    if (!clientCardsById.has(card.id)) {
      clientCardsById.set(card.id, normalizeClientCard(card));
    }
  }

  for (const product of diskStockProducts) {
    if (!stockProductsById.has(product.id)) {
      stockProductsById.set(product.id, normalizeStockProduct(product));
    }
  }

  for (const sale of diskStockSales) {
    if (!stockSalesById.has(sale.id)) {
      stockSalesById.set(sale.id, normalizeStockSale(sale));
    }

    for (const movement of diskStockMovements) {
      if (!stockMovementsById.has(movement.id)) {
        stockMovementsById.set(movement.id, movement);
      }
    }
  }

  for (const cierre of diskCierres) {
    if (!cierreCajaById.has(cierre.id)) {
      cierreCajaById.set(cierre.id, normalizeCierre(cierre));
    }
  }

  for (const dailyPayment of diskDailyPayments) {
    if (!dailyPaymentsByDateIso.has(dailyPayment.dateIso)) {
      dailyPaymentsByDateIso.set(dailyPayment.dateIso, normalizeDailyPaymentSummary(dailyPayment));
    }
  }

  if (
    diskUsers.length > 0 ||
    diskCards.length > 0 ||
    diskStockProducts.length > 0 ||
    diskStockSales.length > 0 ||
    diskCierres.length > 0 ||
    diskDailyPayments.length > 0
  ) {
    console.log(
      `DISK: ${diskUsers.length} usuario(s), ${diskCards.length} ficha(s) de cliente, ${diskStockProducts.length} producto(s) de almacén, ${diskStockSales.length} venta(s) de stock, ${diskCierres.length} cierre(s) y ${diskDailyPayments.length} acumulado(s) diario(s) de cobros cargados.`,
    );
  }

  syncAdminOwnerEmailFromUsers();

  if (dbUsersCount === 0 && usersByEmail.size > 0) {
    void persistUsersToDisk();
  }

  if (dbCardsCount === 0 && clientCardsById.size > 0) {
    void persistClientCardsToDisk();
  }

  if (dbStockProductsCount === 0 && stockProductsById.size > 0) {
    void persistStockProductsToDisk();
  }

  if (dbCierresCount === 0 && cierreCajaById.size > 0) {
    void persistCierreCajaToDisk();
  }

  if (dbDailyPaymentsCount === 0 && dailyPaymentsByDateIso.size > 0) {
    void persistDailyPaymentsToDisk();
  }

  if (stockProductsById.size > 0) {
    void persistStockProductsToDisk();
  }

  if (stockSalesById.size > 0) {
    void persistStockSalesToDisk();
  }

  if (stockMovementsById.size > 0) {
    void persistStockMovementsToDisk();
  }

  if (cierreCajaById.size > 0) {
    void persistCierreCajaToDisk();
  }

  if (dailyPaymentsByDateIso.size > 0) {
    void persistDailyPaymentsToDisk();
  }
};

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const initializeFromDbWithRetry = async (
  maxAttempts: number,
  retryDelayMs: number,
): Promise<void> => {
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await initializeFromDb();

      if (attempt > 1) {
        console.log(
          `[persistencia] inicializacion completada en intento ${attempt}/${maxAttempts}`,
        );
      }

      return;
    } catch (error) {
      lastError = error;
      console.error(
        `[persistencia] fallo de inicializacion intento ${attempt}/${maxAttempts}:`,
        error,
      );

      if (attempt < maxAttempts) {
        await wait(retryDelayMs);
      }
    }
  }

  throw lastError ?? new Error('Fallo desconocido al inicializar persistencia.');
};

const startReservationReminderScheduler = (): void => {
  const run = async (): Promise<void> => {
    try {
      const reservations = await listReservationsForAdmin();
      await dispatch48hReservationReminders(reservations);
      await dispatch48hSignalPaymentReminders(reservations);
    } catch (error) {
      console.error('Error ejecutando scheduler de recordatorios 48h:', error);
    }
  };

  void run();
  setInterval(
    () => {
      void run();
    },
    15 * 60 * 1000,
  );
};

if (isMainModule(import.meta.url)) {
  if (isProductionEnvironment && !configuredAuthSessionSecret) {
    throw new Error('AUTH_SESSION_SECRET es obligatorio en producción.');
  }

  const port = process.env['PORT'] || 4000;
  const allowMemoryFallback = process.env['ALLOW_MEMORY_RESERVAS_FALLBACK'] === 'true';
  const initMaxAttemptsRaw = Number(process.env['DB_INIT_MAX_ATTEMPTS'] ?? '3');
  const initRetryDelayMsRaw = Number(process.env['DB_INIT_RETRY_DELAY_MS'] ?? '1500');
  const initMaxAttempts =
    Number.isFinite(initMaxAttemptsRaw) && initMaxAttemptsRaw > 0
      ? Math.trunc(initMaxAttemptsRaw)
      : 3;
  const initRetryDelayMs =
    Number.isFinite(initRetryDelayMsRaw) && initRetryDelayMsRaw >= 0
      ? Math.trunc(initRetryDelayMsRaw)
      : 1500;

  console.log(
    `[persistencia] fallback_memoria=${allowMemoryFallback ? 'activo' : 'desactivado'} | node_env=${process.env['NODE_ENV'] ?? 'undefined'}`,
  );

  const startServer = (): void => {
    seedAuthUsers();
    startReservationReminderScheduler();
    startBirthdayNotificationScheduler();
    app.listen(port, (error) => {
      if (error) {
        throw error;
      }

      console.log(`Node Express server listening on http://localhost:${port}`);
    });
  };

  initializeFromDbWithRetry(initMaxAttempts, initRetryDelayMs)
    .then(() => {
      startServer();
    })
    .catch((error) => {
      console.error('Error en inicialización desde DB:', error);

      if (!allowMemoryFallback) {
        console.error(
          'Abortando arranque para evitar inconsistencias de persistencia. Define ALLOW_MEMORY_RESERVAS_FALLBACK=true solo para desarrollo temporal.',
        );
        return;
      }

      console.warn('Continuando con fallback de memoria por configuración explícita.');
      startServer();
    });
}

export const reqHandler = createNodeRequestHandler(app);
