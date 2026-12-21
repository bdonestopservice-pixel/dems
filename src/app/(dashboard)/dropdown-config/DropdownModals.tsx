'use client'

import { useEffect } from 'react'
import { Check, Trash2, AlertCircle, Loader2, AlertTriangle } from 'lucide-react'

export interface FeedbackModalState {
  type: 'success' | 'error'
  title: string
  message: string
}

export interface DeleteConfirmState {
  title: string
  itemLabel: string
  message: string
  warning?: string
  onConfirm: () => Promise<void>
}

export interface DropdownFeedback {
  showSuccess: (title: string, message: string) => void
  showError: (title: string, message: string) => void
  confirmDelete: (opts: DeleteConfirmState) => void
}

interface DropdownModalsProps {
  feedback: FeedbackModalState | null
  onCloseFeedback: () => void
  deleteConfirm: DeleteConfirmState | null
  deleting: boolean
  onCancelDelete: () => void
  onExecuteDelete: () => void
}

export function DropdownModals({
  feedback,
  onCloseFeedback,
  deleteConfirm,
  deleting,
  onCancelDelete,
  onExecuteDelete,
}: DropdownModalsProps) {
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        if (feedback) onCloseFeedback()
        else if (deleteConfirm && !deleting) onCancelDelete()
      }
    }
    if (feedback || deleteConfirm) {
      window.addEventListener('keydown', handleKeyDown)
      return () => window.removeEventListener('keydown', handleKeyDown)
    }
  }, [feedback, deleteConfirm, deleting, onCloseFeedback, onCancelDelete])

  return (
    <>
      {/* ============================================================ */}
      {/* Success / Error Popup Modal (สไตล์เดียวกับหน้าพนักงาน)       */}
      {/* ============================================================ */}
      {feedback && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-xs animate-in fade-in duration-200"
          onClick={onCloseFeedback}
        >
          <div
            className="bg-white rounded-3xl border border-[#E1E6EF] shadow-2xl max-w-[420px] w-full p-7 sm:p-9 text-center animate-in zoom-in-95 duration-200 relative"
            onClick={(e) => e.stopPropagation()}
          >
            {feedback.type === 'success' ? (
              <div className="w-20 h-20 rounded-full bg-[#DEF7EC] flex items-center justify-center mx-auto mb-5">
                <div className="w-14 h-14 rounded-full bg-[#16A34A] flex items-center justify-center shadow-xs">
                  <Check className="w-7 h-7 text-white stroke-[3]" />
                </div>
              </div>
            ) : (
              <div className="w-20 h-20 rounded-full bg-[#FCE8E8] flex items-center justify-center mx-auto mb-5">
                <div className="w-14 h-14 rounded-full bg-[#E5484D] flex items-center justify-center shadow-xs">
                  <AlertCircle className="w-7 h-7 text-white stroke-[2.5]" />
                </div>
              </div>
            )}

            <h3 className="text-lg sm:text-xl font-bold text-[#16233D] tracking-tight mb-2">
              {feedback.title}
            </h3>

            <p className="text-xs sm:text-sm text-[#5B6B85] leading-relaxed mb-7 whitespace-pre-line">
              {feedback.message}
            </p>

            <button
              type="button"
              onClick={onCloseFeedback}
              className={
                feedback.type === 'success'
                  ? 'w-full py-3 px-4 rounded-xl text-sm font-bold text-white bg-[#16A34A] hover:bg-[#15803D] active:bg-[#166534] transition-colors shadow-xs'
                  : 'w-full py-3 px-4 rounded-xl text-sm font-bold text-white bg-[#E5484D] hover:bg-[#D13B40] active:bg-[#B91C1C] transition-colors shadow-xs'
              }
            >
              ตกลง
            </button>
          </div>
        </div>
      )}

      {/* ============================================================ */}
      {/* Delete Confirmation Modal                                    */}
      {/* ============================================================ */}
      {deleteConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-xs animate-in fade-in duration-200"
          onClick={() => {
            if (!deleting) onCancelDelete()
          }}
        >
          <div
            className="bg-white rounded-3xl border border-[#E1E6EF] shadow-2xl max-w-[440px] w-full p-7 sm:p-9 text-center animate-in zoom-in-95 duration-200 relative"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Red Delete Icon Halo */}
            <div className="w-20 h-20 rounded-full bg-[#FCE8E8] flex items-center justify-center mx-auto mb-5">
              <div className="w-14 h-14 rounded-full bg-[#E5484D] flex items-center justify-center shadow-xs">
                <Trash2 className="w-6 h-6 text-white stroke-[2.5]" />
              </div>
            </div>

            <h3 className="text-lg sm:text-xl font-bold text-[#16233D] tracking-tight mb-2">
              {deleteConfirm.title}
            </h3>

            <div className="inline-flex items-center px-3.5 py-1.5 rounded-xl bg-[#F4F6FA] border border-[#E1E6EF] text-sm font-bold text-[#16233D] mb-3 max-w-full">
              <span className="truncate">{deleteConfirm.itemLabel}</span>
            </div>

            <p className="text-xs sm:text-sm text-[#5B6B85] leading-relaxed mb-5">
              {deleteConfirm.message}
            </p>

            {deleteConfirm.warning && (
              <div className="flex items-start gap-2.5 text-left px-3.5 py-2.5 rounded-xl bg-[#FEF3E2] border border-[#F59E0B]/30 text-xs text-[#92400E] leading-relaxed mb-6">
                <AlertTriangle size={15} className="text-[#D97706] flex-shrink-0 mt-0.5" />
                <span>{deleteConfirm.warning}</span>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 w-full">
              <button
                type="button"
                disabled={deleting}
                onClick={onCancelDelete}
                className="w-full py-3 px-4 rounded-xl text-xs sm:text-sm font-semibold border border-[#E1E6EF] text-[#16233D] bg-white hover:bg-[#F4F6FA] transition-colors disabled:opacity-50"
              >
                ยกเลิก
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={onExecuteDelete}
                className="w-full py-3 px-4 rounded-xl text-xs sm:text-sm font-bold text-white bg-[#E5484D] hover:bg-[#D13B40] active:bg-[#B91C1C] transition-colors shadow-xs flex items-center justify-center gap-1.5 disabled:opacity-60"
              >
                {deleting ? (
                  <>
                    <Loader2 size={15} className="animate-spin" />
                    กำลังลบ...
                  </>
                ) : (
                  <>
                    <Trash2 size={15} />
                    ยืนยันการลบ
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
