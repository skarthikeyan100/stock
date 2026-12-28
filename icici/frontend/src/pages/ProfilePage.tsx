import { useState, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Container, Card, Form, Button, Badge, Alert, Spinner, Row, Col, Tab, Tabs } from 'react-bootstrap';
import MyTrades from '../components/MyTrades';
import AccountLevelCard from '../components/AccountLevelCard';
import { useAuth } from '../context/AuthContext';
import NotificationBell from '../components/NotificationBell';
import { orderErrorText } from '../utils/orderErrorText';
import ThemeToggle from '../components/ThemeToggle';
import { readError, apiFetch } from '../utils/api';
import ChangePasswordCard from '../components/ChangePasswordCard';
import MySalary from '../components/MySalary';
import { userLabel } from '../utils/userLabel';

function VerifiedBadge({ verified, hasValue }: { verified: boolean; hasValue: boolean }) {
  if (verified) return <Badge bg="success" className="ms-2">Verified</Badge>;
  if (hasValue) return <Badge bg="warning" text="dark" className="ms-2">Under Verification</Badge>;
  return <Badge bg="secondary" className="ms-2">Pending</Badge>;
}

// Same three states as VerifiedBadge, but a different color (blue, not amber)
// for the "has a value, not yet verified" case - this badge is about the
// OCR-extracted number specifically, not the document's own review status
// shown right above it, so it needs to look visually distinct from it.
function NumberBadge({ verified, hasValue }: { verified: boolean; hasValue: boolean }) {
  if (verified) return <Badge bg="success" className="me-2">Verified</Badge>;
  if (hasValue) return <Badge bg="info" text="dark" className="me-2">Extracted</Badge>;
  return <Badge bg="secondary" className="me-2">Pending</Badge>;
}

type DocType = 'pan' | 'aadhar';

export default function ProfilePage() {
  const { user, logout, refreshUser, isAdmin } = useAuth();
  const handleLogout = async () => {
    if (!(await logout())) window.alert('Logout could not be completed - please try again.');
  };
  const navigate = useNavigate();

  const [phone, setPhone] = useState(user?.phone ?? '');
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [phoneSaved, setPhoneSaved] = useState(false);
  const [phoneSaving, setPhoneSaving] = useState(false);

  const [investmentMode, setInvestmentMode] = useState<'lotCount' | 'investmentAmount'>(user?.investmentMode ?? 'investmentAmount');
  const [modeSaved, setModeSaved] = useState(false);
  const [modeSaving, setModeSaving] = useState(false);
  const [modeError, setModeError] = useState<string | null>(null);

  // PAN/Aadhaar numbers are OCR-extracted from the uploaded document, not
  // typed by the user (see uploadDocument) - this only tracks whether the
  // last upload failed to yield a readable number, so we can prompt for a
  // clearer photo instead of falling back to manual entry.
  const [needsClearerPhoto, setNeedsClearerPhoto] = useState<Record<'pan' | 'aadhar', boolean>>({
    pan: false, aadhar: false,
  });

  const [uploadStatus, setUploadStatus] = useState<Record<DocType, 'idle' | 'uploading' | 'done' | 'error'>>({
    pan: 'idle', aadhar: 'idle',
  });
  const [uploadedIds, setUploadedIds] = useState<Record<DocType, string | undefined>>({
    pan: user?.panCardId,
    aadhar: user?.aadharDocId,
  });
  const [uploadError, setUploadError] = useState<Partial<Record<DocType, string>>>({});

  const docVerified: Record<DocType, boolean> = {
    pan: user?.panVerified ?? false,
    aadhar: user?.aadharVerified ?? false,
  };

  const kycComplete =
    !!uploadedIds.pan && docVerified.pan &&
    !!uploadedIds.aadhar && docVerified.aadhar;

  const panRef = useRef<HTMLInputElement>(null);
  const aadharRef = useRef<HTMLInputElement>(null);

  const refMap: Record<DocType, React.RefObject<HTMLInputElement>> = {
    pan: panRef, aadhar: aadharRef,
  };

  const [holderName, setHolderName] = useState(user?.bankAccountHolderName ?? '');
  const [accountNumber, setAccountNumber] = useState('');
  const [ifsc, setIfsc] = useState(user?.bankIFSC ?? '');
  const [upiId, setUpiId] = useState(user?.upiId ?? '');
  const [editingBank, setEditingBank] = useState(false);
  const [bankSaving, setBankSaving] = useState(false);
  const [bankSaved, setBankSaved] = useState(false);
  const [bankError, setBankError] = useState<string | null>(null);

  const [searchParams, setSearchParams] = useSearchParams();
  // Salary and password belong to employee accounts (an admin has neither).
  const isEmployee = user?.role === 'employee';
  const tabs = isEmployee ? ['profile', 'trades', 'salaries'] : ['profile', 'trades'];
  const profileTab = tabs.includes(searchParams.get('tab') ?? '') ? (searchParams.get('tab') as string) : 'profile';
  const setProfileTab = (k: string) => setSearchParams(k === 'profile' ? {} : { tab: k }, { replace: true });

  const saveBankDetails = async () => {
    if (!user) return;
    setBankSaving(true);
    setBankSaved(false);
    setBankError(null);
    try {
      const res = await apiFetch(`/users/${encodeURIComponent(user.email)}/bank-details`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bankAccountHolderName: holderName,
          bankAccountNumber: accountNumber || undefined,
          bankIFSC: ifsc,
          upiId,
        }),
      });
      if (!res.ok) throw new Error(await readError(res));
      setBankSaved(true);
      setEditingBank(false);
      setTimeout(() => setBankSaved(false), 3000);
      await refreshUser().catch(() => undefined);
    } catch (e: any) {
      setBankError(e?.message || 'Failed to save bank details');
    } finally {
      setBankSaving(false);
    }
  };

  const savePhone = async () => {
    setPhoneError(null);
    setPhoneSaved(false);
    if (phone && !/^\+?[\d\s\-()]{7,15}$/.test(phone)) {
      setPhoneError('Enter a valid phone number');
      return;
    }
    setPhoneSaving(true);
    try {
      const res = await apiFetch(`/users/${encodeURIComponent(user!.email)}/profile`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone }),
      });
      if (!res.ok) throw new Error('Failed to save');
      setPhoneSaved(true);
      setTimeout(() => setPhoneSaved(false), 3000);
    } catch {
      setPhoneError('Failed to save phone number');
    } finally {
      setPhoneSaving(false);
    }
  };

  const saveInvestmentMode = async () => {
    setModeError(null);
    setModeSaved(false);
    setModeSaving(true);
    try {
      const res = await apiFetch(`/users/${encodeURIComponent(user!.email)}/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ investmentMode }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || 'Failed to save investment mode');
      }
      setModeSaved(true);
      setTimeout(() => setModeSaved(false), 3000);
    } catch (e) {
      setModeError(e instanceof Error ? e.message : 'Failed to save investment mode'); // the server's own reason (e.g. Beginner accounts cannot use fixed lots)
    } finally {
      setModeSaving(false);
    }
  };

  const uploadDocument = async (docType: DocType, file: File) => {
    if (file.size > 5 * 1024 * 1024) {
      setUploadStatus(prev => ({ ...prev, [docType]: 'error' }));
      setUploadError(prev => ({ ...prev, [docType]: 'File is larger than 5MB' }));
      return;
    }
    setUploadStatus(prev => ({ ...prev, [docType]: 'uploading' }));
    setNeedsClearerPhoto(prev => ({ ...prev, [docType]: false }));
    try {
      const formData = new FormData();
      formData.append('file', file);
      const res = await apiFetch(`/users/${encodeURIComponent(user!.email)}/documents/${docType}`, {
        method: 'POST',
        body: formData,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Upload failed (server returned ${res.status})`);
      }
      const data = await res.json();
      setUploadedIds(prev => ({ ...prev, [docType]: data.id }));
      setUploadStatus(prev => ({ ...prev, [docType]: 'done' }));
      // PAN/Aadhaar numbers are read from the document itself via OCR (see
      // POST /users/:email/documents/:docType) - never typed by the user -
      // so refresh the session user to pick up the newly extracted number.
      if (docType === 'pan' || docType === 'aadhar') {
        if (!data.numberExtracted) {
          setNeedsClearerPhoto(prev => ({ ...prev, [docType]: true }));
        }
        // A failed profile refresh must not turn a successful upload into an 'error'.
        refreshUser().catch((err: unknown) => console.error('refreshUser after upload failed:', err));
      }
    } catch (e: any) {
      setUploadStatus(prev => ({ ...prev, [docType]: 'error' }));
      // A apiFetch() that never reached the server (server not running, no
      // network) throws a generic "Failed to fetch" TypeError, not an HTTP
      // error - surface that distinctly rather than implying the file itself
      // was rejected.
      setUploadError(prev => ({ ...prev, [docType]: e instanceof TypeError ? "Couldn't reach the server - is it running?" : e.message }));
    }
  };

  // A plain render helper (called as a function below, not mounted as a component): a component defined inside render is a new type every
  // render, so React remounted it and dropped the file input's state on every state change.
  // PAN/Aadhar doc row plus the number OCR-extracted from it (see
  // uploadDocument) printed underneath - read-only by design, since it comes
  // from the document itself, never typed in, so it can't drift from what's
  // actually on the proof on file.
  const IdDocRow = ({ docType, label, numberLabel, masked, verified, isLast = false }: { docType: 'pan' | 'aadhar'; label: string; numberLabel: string; masked: string | undefined; verified: boolean; isLast?: boolean }) => (
    <div className={`py-2 ${isLast ? '' : 'border-bottom'}`}>
      <div className="d-flex align-items-center justify-content-between">
        <div>
          <span className="fw-semibold">{label}</span>
          <VerifiedBadge verified={verified} hasValue={!!uploadedIds[docType]} />
          {uploadedIds[docType] && <span className="ms-2 text-muted small">Uploaded</span>}
          {uploadStatus[docType] === 'error' && (
            <span className="ms-2 text-danger small">{uploadError[docType] || 'Upload failed'}</span>
          )}
        </div>
        <div className="d-flex align-items-center gap-2">
          {uploadStatus[docType] === 'uploading' && <Spinner animation="border" size="sm" />}
          <input
            type="file"
            accept=".pdf,.jpg,.jpeg,.png"
            className="d-none"
            ref={refMap[docType]}
            onChange={e => { if (e.target.files?.[0]) uploadDocument(docType, e.target.files[0]); }}
          />
          <Button
            variant="outline-primary"
            size="sm"
            disabled={uploadStatus[docType] === 'uploading'}
            onClick={() => refMap[docType].current?.click()}
          >
            {uploadedIds[docType] ? 'Replace' : 'Upload'}
          </Button>
        </div>
      </div>
      <div className="mt-1">
        <NumberBadge verified={verified} hasValue={!!masked} />
        {masked ? (
          <span className="text-muted small">{numberLabel}: {masked}</span>
        ) : (
          <span className="text-muted small">
            {needsClearerPhoto[docType] ? `Couldn't read your ${numberLabel.toLowerCase()} clearly — please upload a clearer photo above` : `${numberLabel} will appear here once extracted`}
          </span>
        )}
      </div>
    </div>
  );

  return (
    <div className="min-vh-100 bg-body-tertiary">
      <div className="bg-dark bg-opacity-10 border-bottom">
        {/* Menu on the left, same order as the trading header: title, theme, bell, then page buttons */}
        <Container className="py-2 d-flex align-items-center gap-3">
          <span className="fw-bold">My Profile</span>
          <ThemeToggle />
          <NotificationBell format={(message) => orderErrorText(message, isAdmin)} />
          <Button variant="outline-secondary" size="sm" onClick={() => navigate('/trade')}>← Trading</Button>
          <Button variant="outline-secondary" size="sm" onClick={handleLogout}>Logout</Button>
        </Container>
      </div>

      <Container className="py-4" style={{ maxWidth: 900 }}>

        <div className="d-flex align-items-center gap-3 mb-4">
          {user?.picture && <img src={user.picture} alt="" width={56} height={56} className="rounded-circle" />}
          <div>
            <div className="fw-bold fs-5">{user?.name}</div>
            <div className="text-muted small">{userLabel(user?.email)}</div>
          </div>
        </div>

        <Tabs activeKey={profileTab} onSelect={(k) => setProfileTab(k || 'profile')} className="mb-3">
          <Tab eventKey="profile" title="Profile">
        {isEmployee && (
          <Card className="mb-3">
            <Card.Header className="fw-bold">Offer letter</Card.Header>
            <Card.Body>
              {user?.offerLetterId
                ? <a className="btn btn-sm btn-outline-primary" href={`/users/${encodeURIComponent(user.email)}/offer-letter`} target="_blank" rel="noreferrer">View offer letter</a>
                : <p className="text-muted small mb-0">No offer letter on your account.</p>}
            </Card.Body>
          </Card>
        )}

        {/* Contact Info */}
        <Card className="mb-3">
          <Card.Header className="fw-bold">Contact Information</Card.Header>
          <Card.Body>
            <Form.Group className="mb-3">
              <Form.Label>{isEmployee ? 'Username' : 'Email'}</Form.Label>
              <Form.Control value={userLabel(user?.email)} readOnly className="bg-body-tertiary" />
            </Form.Group>
            <Form.Group>
              <Form.Label>Phone</Form.Label>
              <Row className="g-2 align-items-center">
                <Col>
                  <div className="d-flex align-items-center gap-2">
                    <Form.Control
                      type="tel"
                      placeholder="+91 98765 43210"
                      value={phone}
                      onChange={e => setPhone(e.target.value)}
                      isInvalid={!!phoneError}
                    />
                    <VerifiedBadge verified={user?.phoneVerified ?? false} hasValue={!!phone} />
                  </div>
                  {phoneError && <div className="text-danger small mt-1">{phoneError}</div>}
                </Col>
                <Col xs="auto">
                  <Button variant="primary" size="sm" onClick={savePhone} disabled={phoneSaving}>
                    {phoneSaving ? <Spinner animation="border" size="sm" /> : 'Save'}
                  </Button>
                </Col>
              </Row>
              {phoneSaved && <div className="text-success small mt-1">Phone saved</div>}
            </Form.Group>
          </Card.Body>
        </Card>

        {!isEmployee && <AccountLevelCard />}

        {/* Investment Mode */}
        <Card className="mb-3">
          <Card.Header className="fw-bold">Trading Mode</Card.Header>
          <Card.Body>
            <Form.Group className="mb-2">
              <Form.Label className="fw-semibold">Investment Mode</Form.Label>
              <Form.Select
                value={investmentMode}
                disabled={user?.investmentModeLocked === true}
                onChange={e => setInvestmentMode(e.target.value as 'lotCount' | 'investmentAmount')}
              >
                <option value="investmentAmount">Investment Amount</option>
                <option value="lotCount" disabled={user?.proficiencyLevel !== 'advanced' && user?.role !== 'admin'}>Lot Count{user?.proficiencyLevel !== 'advanced' && user?.role !== 'admin' ? ' (Advanced only)' : ''}</option>
              </Form.Select>
              {user?.investmentModeLocked && <Form.Text className="text-muted">Locked by an admin - contact them to change it.</Form.Text>}
            </Form.Group>

            {user?.role !== 'admin' && user?.role !== 'contractor' && user?.proficiencyLevel !== 'advanced' && user?.beginnerBuy ? (
              <Alert variant="info" className="small py-2 mb-3">
                <strong>Investment Amount mode:</strong> Each trade buys about &#8377;{user.beginnerBuy.investmentAmount.toLocaleString('en-IN')} worth, at least {user.beginnerBuy.minQuantity} quantity. If the usual strike is too costly for that, a strike farther out of the money is bought.
              </Alert>
            ) : investmentMode === 'investmentAmount' ? (
              <Alert variant="info" className="small py-2 mb-3">
                <strong>Investment Amount mode:</strong> Each trade is sized to as many lots as your remaining capital (&#8377;{(user?.accountCapital ?? user?.investmentAmount ?? 100000).toLocaleString()}) covers at the option's current price, rather than a fixed lot count. {user?.role !== 'admin' && 'You can place at most 3 trades a day in this mode. '}There is no lot-count cap in this mode: only your capital (net of open positions and pending orders), the per-order cap and the exchange freeze quantity limit a buy. Your investment amount is set by an admin — contact them to change it.
              </Alert>
            ) : (
              <Alert variant="info" className="small py-2 mb-3">
                <strong>Lot Count mode:</strong> Each trade buys a fixed number of lots regardless of price. Multiple simultaneous positions are possible, and the system will average down if the price moves against you up to your configured lot limit.
              </Alert>
            )}
            {user?.perOrderCap !== undefined && (
              <div className="text-muted small mb-3">Per-order cap (admin-set): &#8377;{user.perOrderCap.toLocaleString()}</div>
            )}

            <div className="d-flex align-items-center gap-3">
              <Button variant="primary" size="sm" onClick={saveInvestmentMode} disabled={modeSaving}>
                {modeSaving ? <Spinner animation="border" size="sm" /> : 'Save Mode'}
              </Button>
              {modeSaved && <span className="text-success small">Investment mode saved</span>}
              {modeError && <span className="text-danger small">{modeError}</span>}
            </div>
          </Card.Body>
        </Card>

        {/* KYC Documents */}
        <Card>
          <Card.Header className="fw-bold">
            KYC Documents &amp; Identity
            {kycComplete
              ? <Badge bg="success" className="ms-2">Complete</Badge>
              : (uploadedIds.pan || uploadedIds.aadhar)
                ? <Badge bg="warning" text="dark" className="ms-2">Under Verification</Badge>
                : <Badge bg="secondary" className="ms-2">Pending</Badge>
            }
          </Card.Header>
          <Card.Body>
            {kycComplete ? (
              <Alert variant="success" className="small py-2 mb-3">
                Your KYC is complete. All documents have been uploaded and verified.
              </Alert>
            ) : (
              <Alert variant="info" className="small py-2 mb-3">
                Upload PDF, JPG, or PNG files (max 5MB each). Documents are reviewed and verified by admin.
              </Alert>
            )}

            {IdDocRow({ docType: 'pan', label: 'PAN Card', numberLabel: 'PAN Number', masked: user?.panNumberMasked, verified: docVerified.pan })}
            {IdDocRow({ docType: 'aadhar', label: 'Aadhar Proof', numberLabel: 'Aadhar Number', masked: user?.aadharNumberMasked, verified: docVerified.aadhar, isLast: true })}
          </Card.Body>
        </Card>

        <div className="mt-3" />

        <Card className="mb-3">
          <Card.Header className="fw-bold d-flex justify-content-between align-items-center">
            Bank Details
            {!editingBank && (
              <Button
                size="sm"
                variant="outline-primary"
                onClick={() => {
                  // Start from the saved values, not whatever a previous, cancelled edit left in the inputs.
                  setHolderName(user?.bankAccountHolderName ?? '');
                  setAccountNumber('');
                  setIfsc(user?.bankIFSC ?? '');
                  setUpiId(user?.upiId ?? '');
                  setBankError(null);
                  setEditingBank(true);
                }}
              >
                Edit
              </Button>
            )}
          </Card.Header>
          {/* The form is always shown: read mode disables the inputs and the Save/Cancel buttons, and shows the saved values
              (or "Not set"). The account number is never returned in full - the masked value is shown instead. */}
          <Card.Body>
            <Row className="g-2">
              <Col md={6}>
                <Form.Group className="mb-2">
                  <Form.Label className="small">Account Holder Name</Form.Label>
                  <Form.Control
                    size="sm"
                    disabled={!editingBank}
                    placeholder={editingBank ? 'Enter account holder name' : 'Not set'}
                    value={editingBank ? holderName : (user?.bankAccountHolderName ?? '')}
                    onChange={e => setHolderName(e.target.value)}
                  />
                </Form.Group>
              </Col>
              <Col md={6}>
                <Form.Group className="mb-2">
                  <Form.Label className="small">Account Number</Form.Label>
                  <Form.Control
                    size="sm"
                    disabled={!editingBank}
                    placeholder={editingBank ? (user?.bankAccountNumberMasked || 'Enter account number') : 'Not set'}
                    value={editingBank ? accountNumber : (user?.bankAccountNumberMasked ?? '')}
                    onChange={e => setAccountNumber(e.target.value)}
                  />
                </Form.Group>
              </Col>
              <Col md={6}>
                <Form.Group className="mb-2">
                  <Form.Label className="small">IFSC</Form.Label>
                  <Form.Control
                    size="sm"
                    disabled={!editingBank}
                    placeholder={editingBank ? 'Enter IFSC' : 'Not set'}
                    value={editingBank ? ifsc : (user?.bankIFSC ?? '')}
                    onChange={e => setIfsc(e.target.value.toUpperCase())}
                  />
                </Form.Group>
              </Col>
              <Col md={6}>
                <Form.Group className="mb-2">
                  <Form.Label className="small">UPI ID</Form.Label>
                  <Form.Control
                    size="sm"
                    disabled={!editingBank}
                    placeholder={editingBank ? 'Enter UPI ID' : 'Not set'}
                    value={editingBank ? upiId : (user?.upiId ?? '')}
                    onChange={e => setUpiId(e.target.value)}
                  />
                </Form.Group>
              </Col>
            </Row>
            <div className="d-flex gap-2 align-items-center">
              <Button size="sm" onClick={saveBankDetails} disabled={!editingBank || bankSaving}>
                {bankSaving ? <Spinner animation="border" size="sm" /> : 'Save'}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={!editingBank || bankSaving}
                onClick={() => { setBankError(null); setEditingBank(false); }}
              >
                Cancel
              </Button>
              {bankSaved && <span className="text-success small">Bank details saved</span>}
            </div>
            {bankError && <div className="text-danger small mt-2">{bankError}</div>}
          </Card.Body>
        </Card>

        {isEmployee && <ChangePasswordCard />}
          </Tab>
          <Tab eventKey="trades" title="Trades" mountOnEnter>
            {user && <MyTrades email={user.email} />}
          </Tab>
          {isEmployee && (
            <Tab eventKey="salaries" title="Salaries" mountOnEnter>
              {user && <MySalary email={user.email} />}
            </Tab>
          )}
        </Tabs>
      </Container>
    </div>
  );
}
