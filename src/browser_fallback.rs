//! Явный режим `--browser`: тот же сервер, без инициализации Tauri/WebView2.
use axum::{
    extract::{ConnectInfo, Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    Router,
};
use std::{
    net::{Ipv4Addr, SocketAddr, TcpListener},
    sync::{Arc, Mutex},
};

const OPEN_PREFIX: &str = "/__pfs_browser/open/";

#[derive(Clone)]
pub(crate) struct BrowserSession {
    host: String,
    origin: String,
    open_key: Arc<Mutex<Option<String>>>,
    cookie_name: String,
    cookie_key: String,
}

impl BrowserSession {
    pub(crate) fn bind() -> std::io::Result<(TcpListener, u16)> {
        // Отдельный порт исключает смешение с ранее запущенным сервером и его LAN-настройкой.
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;
        Ok((listener, port))
    }

    pub(crate) fn new(port: u16) -> (Self, String) {
        let host = format!("127.0.0.1:{port}");
        let origin = format!("http://{host}");
        let open_key = super::generate_pairing_token();
        let url = format!("{origin}{OPEN_PREFIX}{open_key}");
        let session = Self {
            host,
            origin,
            open_key: Arc::new(Mutex::new(Some(open_key))),
            cookie_name: format!("pfs_{}", uuid::Uuid::new_v4().simple()),
            cookie_key: super::generate_pairing_token(),
        };
        (session, url)
    }

    pub(crate) fn protect(self, router: Router) -> Router {
        router
            .route(
                "/__pfs_browser/open/:key",
                axum::routing::get(|| async { StatusCode::NOT_FOUND }),
            )
            .layer(middleware::from_fn_with_state(self, authorize))
    }
}

async fn authorize(
    State(session): State<BrowserSession>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Response {
    let method = request.method();
    let path = request.uri().path();
    let headers = request.headers();
    let origin = headers.get(header::ORIGIN);
    let exact_origin = origin.is_some_and(|value| value.as_bytes() == session.origin.as_bytes());
    let same_fetch_context = headers
        .get("sec-fetch-site")
        .is_none_or(|value| matches!(value.as_bytes(), b"same-origin" | b"none"));
    let read_only = matches!(*method, Method::GET | Method::HEAD);
    let valid_host = headers
        .get(header::HOST)
        .is_some_and(|value| value.as_bytes() == session.host.as_bytes());

    let response = if !remote.ip().is_loopback()
        || !valid_host
        || !same_fetch_context
        || (origin.is_some() && !exact_origin)
        || (!read_only && !exact_origin)
    {
        (
            StatusCode::FORBIDDEN,
            "Запрос разрешён только с локальной страницы PhotoFrame.",
        )
            .into_response()
    } else if let Some(key) = path.strip_prefix(OPEN_PREFIX) {
        let consumed = *method == Method::GET
            && session.open_key.lock().is_ok_and(|mut stored| {
                let matches = stored.as_ref().is_some_and(|secret| {
                    super::constant_time_equal(secret.as_bytes(), key.as_bytes())
                });
                if matches {
                    *stored = None;
                }
                matches
            });
        if consumed {
            let cookie = format!(
                "{}={}; Path=/; HttpOnly; SameSite=Strict",
                session.cookie_name, session.cookie_key
            );
            // Имя и значение формируются только из ASCII UUID.
            (
                StatusCode::SEE_OTHER,
                [
                    (header::LOCATION, "/"),
                    (header::SET_COOKIE, cookie.as_str()),
                ],
            )
                .into_response()
        } else {
            (
                StatusCode::UNAUTHORIZED,
                "Одноразовая ссылка недействительна. Перезапустите PhotoFrame для новой ссылки.",
            )
                .into_response()
        }
    } else {
        let valid_cookie = headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|raw| raw.to_str().ok())
            .flat_map(|raw| raw.split(';'))
            .filter_map(|pair| pair.trim().split_once('='))
            .any(|(name, value)| {
                name == session.cookie_name
                    && super::constant_time_equal(value.as_bytes(), session.cookie_key.as_bytes())
            });
        if valid_cookie {
            next.run(request).await
        } else {
            (
                StatusCode::UNAUTHORIZED,
                "Откройте одноразовую ссылку из консоли PhotoFrame в этом браузере.",
            )
                .into_response()
        }
    };
    let mut response = response;
    let headers = response.headers_mut();
    for (name, value) in [
        ("cache-control", "no-store"),
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
        ("cross-origin-resource-policy", "same-origin"),
        ("x-frame-options", "DENY"),
        ("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://api.open-meteo.com https://geocoding-api.open-meteo.com; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"),
    ] {
        headers.insert(name, HeaderValue::from_static(value));
    }
    response
}
