"""The same explicit canonical HTTPS origin used by API and renderer."""
import ipaddress
import re
from urllib.parse import urlsplit


def require_public_origin(value):
    try:
        if not isinstance(value, str) or not value or not value.isascii() or '\\' in value:
            raise ValueError()
        parsed = urlsplit(value)
        host = parsed.hostname
        if parsed.scheme != 'https' or not host or parsed.username is not None or parsed.password is not None or parsed.path or parsed.query or parsed.fragment:
            raise ValueError()
        if ':' in host:
            host = '[' + ipaddress.IPv6Address(host).compressed + ']'
        elif re.fullmatch(r'(?:[0-9]+|0x[0-9a-f]+)', host.rstrip('.').rsplit('.', 1)[-1]):
            host = str(ipaddress.IPv4Address(host))
        elif not re.fullmatch(r'[a-z0-9.-]+', host):
            raise ValueError()
        port = parsed.port
        canonical = 'https://' + host + (':' + str(port) if port and port != 443 else '')
        if canonical != value or port == 0:
            raise ValueError()
        return value
    except (ValueError, TypeError, AttributeError) as error:
        raise ValueError('Invalid public origin') from error
